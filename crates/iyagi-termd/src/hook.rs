//! `iyagi-termd hook [--agent claude|codex|opencode|kimi]` — CLI 공식 hooks가 부르는
//! 게이트웨이(개입 신호 SOTA_GAP_REVIEW W1-5 + 에이전트 세션 식별
//! spec `02-runner.md` §8).
//!
//! 동작: 표준 입력으로 hook 페이로드(JSON)를 한 번 읽고, 이벤트 이름에
//! 따라 필요한 RPC를 실행 데몬에 보낸다.
//!
//! | hook 이벤트 | RPC |
//! |---|---|
//! | Claude/Codex `PreToolUse` (파일 편집) | `swarm.claim` — 점유할 수 없으면 호출 거절 |
//! | Claude/Codex `Stop`/`SessionEnd` | `swarm.release` 후 세션 보고 |
//! | `SessionStart`/`SessionEnd`/`UserPromptSubmit`/`Stop` | `agent_session.report` |
//! | `TurnStarted`/`StopFailure` (Kimi), `SubscriptionLimit` (OpenCode) | `agent_session.report` |
//! | `Notification`/`PermissionRequest` | `intervention.report` |
//! | `PostToolUse`/`UserPromptSubmit` (iyagi 터미널 안에서만) | 위 보고에 더해 `swarm.touch` — 응답의 스웜 알림을 표준 출력으로 |
//! | 그 밖 | 아무것도 하지 않는다 |
//!
//! **이 명령은 실행·승인·입력 주입을 하지 않는다**(§2.1: 알림 텍스트를
//! 읽고 PTY에 yes를 넣지 않는다). 편집 거절은 hook 출력으로 전달한다. 스웜 알림(다른 에이전트가
//! 이 터미널이 만지던 파일을 고쳤다, 동료의 메시지)은 hook 출력으로
//! CLI의 컨텍스트에 덧붙는다([`crate::swarm`]). 그리고 **무슨 일이 있어도 0으로
//! 끝난다** — hook이 실패를 들고 돌아가면 CLI가 사용자에게 오류를 보인다.
//! 데몬이 꺼져 있는 것은 hook의 잘못이 아니다.
//!
//! 등록은 사용자 동의 아래 CLI 설정에 추가하는 형태다(앱이 대신 편집하지
//! 않는다). Claude Code(`~/.claude/settings.json`)는 `iyagi-termd hook`,
//! Codex(`~/.codex/hooks.json`)는 `iyagi-termd hook --agent codex`다.
//!
//! 어느 pane에서 왔는지는 세 근거를 이 순서로 쓴다: PTY가 넣어 준 환경
//! 변수 `IYAGI_SESSION_ID`/`IYAGI_WORKLOAD_ID`(hook은 CLI의
//! 환경을, CLI는 PTY의 환경을 물려받는다), 그리고 이 프로세스의 조상 pid
//! 사슬. 셋 다 맞지 않으면 데몬이 기록하지 않는다 — hook 등록은 전역이라
//! iyagi 밖에서 실행된 CLI의 신호도 여기로 오기 때문이다.

use std::io::{Read, Write};
use std::time::{Duration, Instant};

use term_contracts::agent_session::{AgentSessionEvent, AgentSessionReport};
use term_contracts::ids::{SessionId, WorkloadId};
use term_contracts::rpc::{self, methods, HelloRole};
use term_contracts::{InterventionKind, InterventionReport};

use crate::orchestrator::{ENV_SESSION_ID, ENV_WORKLOAD_ID};
use crate::paths::Paths;
use crate::sessions::SyncStream;

/// 표준 입력 상한. `PostToolUse` 페이로드에는 쓴 파일의 내용과 도구 결과가 통째로
/// 실린다 — 알림 문구만 오던 때의 64 KiB로는 큰 파일의 접촉을 놓친다.
const STDIN_LIMIT: usize = 4 * 1024 * 1024;

/// 프레임 한 번 읽기 상한. hook은 **CLI를 붙들고** 돌기 때문에(hook이
/// 끝나야 CLI가 다음 일을 한다) 데몬이 연결만 받아 놓고 조용한 상황에서
/// 무한정 기다려선 안 된다. 3초면 로컬 UDS 응답에는 넉넉하고 사람이 느끼는
/// 멈춤으로는 짧다.
const RPC_READ_TIMEOUT: Duration = Duration::from_secs(3);

/// hook은 hello와 실제 요청에 이 기한을 공유한다. 컨트롤 연결에는 브로드캐스트 이벤트가
/// 섞여 들어오므로 프레임을 여러 번 읽는데, 프레임마다
/// [`RPC_READ_TIMEOUT`]이 붙으면 최악이 64배가 된다.
const RPC_DEADLINE: Duration = Duration::from_secs(5);

/// hook 프로세스가 데몬에 보고할 내용. `Ignore`는 정상 종료다.
enum Action {
    AgentSession(Box<AgentSessionReport>),
    Intervention(Box<InterventionReport>),
    Ignore,
}

/// PTY가 넣어 준 식별자와 조상 pid 사슬. 테스트가 프로세스 환경을 건드리지
/// 않고 규칙을 확인할 수 있도록 값으로 받는다.
struct HookOrigin {
    pty_session_id: Option<String>,
    workload_id: Option<String>,
    ancestor_pids: Vec<u32>,
}

impl HookOrigin {
    /// 실제 프로세스 환경에서 읽는다.
    fn from_process() -> HookOrigin {
        HookOrigin {
            pty_session_id: std::env::var(ENV_SESSION_ID).ok(),
            workload_id: std::env::var(ENV_WORKLOAD_ID).ok(),
            ancestor_pids: term_platform::proc_scan::ancestor_pids(std::process::id()),
        }
    }
}

/// Claude Code의 `PreToolUse`: 거절 규칙이 막는 호출이면 그 답. `home`은 사용자의 홈 폴더다.
fn tool_policy_reply(
    payload: &serde_json::Value,
    agent: &str,
    home: &std::path::Path,
) -> Option<String> {
    if agent != "claude" {
        return None;
    }
    let cwd = payload
        .get("cwd")
        .and_then(|value| value.as_str())
        .map(std::path::Path::new)
        .unwrap_or_else(|| std::path::Path::new(""));
    term_integrations::tool_policy::hook_reply(payload, cwd, home)
}

/// hook은 언제나 0으로 끝난다. 실패는 stderr 한 줄이다.
pub fn run(data_dir: &std::path::Path, agent: &str) -> i32 {
    if let Err(message) = report_from_stdin(data_dir, agent) {
        eprintln!("iyagi-termd hook: {message}");
    }
    0
}

fn report_from_stdin(data_dir: &std::path::Path, agent: &str) -> Result<(), String> {
    let mut input = String::new();
    std::io::stdin()
        .take(STDIN_LIMIT as u64)
        .read_to_string(&mut input)
        .map_err(|e| format!("stdin read: {e}"))?;
    let payload: serde_json::Value =
        serde_json::from_str(&input).map_err(|e| format!("stdin is not JSON: {e}"))?;
    // 거절 규칙이 먼저다: 도구 호출을 막을 때는 그 답만 CLI에 주고 다른 보고는 하지 않는다.
    if let Some(reply) = tool_policy_reply(
        &payload,
        agent,
        &std::env::var_os("HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or_default(),
    ) {
        println!("{reply}");
        return Ok(());
    }

    let origin = HookOrigin::from_process();
    let pty = origin.pty_session_id.as_deref();
    if let Some((method, params)) = crate::swarm::claims::hook_request(&payload, agent, pty) {
        let reply = post(data_dir, method, params);
        if method == crate::swarm::methods::CLAIM {
            // An updated app refreshes this hook while the old daemon keeps running.
            // That daemon holds no claims, so there is no owner to protect.
            if predates_claims(&reply) {
                return Ok(());
            }
            // Only a recognized edit in an Iyagi PTY reaches here. A missing or
            // malformed reply must not authorize a second writer.
            let result = reply.as_ref().ok().and_then(|r| r.get("result"));
            if let Some(output) =
                crate::swarm::claims::decision(result.unwrap_or(&serde_json::Value::Null))
            {
                println!("{output}");
            }
            return reply.map(drop);
        }
        // Session capture must still run if the release RPC failed.
        if let Err(error) = reply {
            eprintln!("iyagi-termd hook: {error}");
        }
    }
    let encode =
        |report: serde_json::Result<serde_json::Value>| report.map_err(|e| format!("encode: {e}"));
    let reported = match classify(&payload, agent, &origin) {
        Action::Ignore => Ok(()),
        Action::AgentSession(report) => encode(serde_json::to_value(&*report))
            .and_then(|params| post(data_dir, methods::AGENT_SESSION_REPORT, params))
            .map(drop),
        Action::Intervention(report) => encode(serde_json::to_value(&*report))
            .and_then(|params| post(data_dir, methods::INTERVENTION_REPORT, params))
            .map(drop),
    };
    // 스웜: 만진 파일을 알리고 쌓인 알림을 받아 CLI가 읽는 hook 출력으로 내보낸다.
    // 앞의 보고와 따로다 — 그쪽이 거절돼도 알림은 전한다.
    let touch = crate::swarm::hook_touch(&payload, agent, pty, &origin.ancestor_pids);
    if let Some((event, params)) = touch {
        let reply = post(data_dir, crate::swarm::methods::TOUCH, params)?;
        if let Some(output) = crate::swarm::hook_output(event, &reply) {
            println!("{output}");
        }
    }
    reported
}

/// A daemon older than `swarm.claim` answers it with "unknown method".
fn predates_claims(reply: &Result<serde_json::Value, String>) -> bool {
    reply
        .as_ref()
        .is_err_and(|error| error.contains("unknown method"))
}

/// 요청 하나를 보내고 데몬의 거절을 오류로 바꾼다.
fn post(
    data_dir: &std::path::Path,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let reply = send_rpc_inner(data_dir, method, params, Some(RPC_DEADLINE))?;
    match reply.get("error") {
        Some(error) => Err(format!("daemon rejected: {error}")),
        None => Ok(reply),
    }
}

/// hook 이벤트 이름 → 어느 보고인가. 세션 이벤트인데 세션 id를 못 읽으면
/// [`Action::Ignore`]다(아무것도 하지 않고 0으로 끝난다).
fn classify(payload: &serde_json::Value, agent: &str, origin: &HookOrigin) -> Action {
    let event = payload
        .get("hook_event_name")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    match event {
        "Notification" | "PermissionRequest" => {
            match map_hook_payload(payload, &hook_source(agent)) {
                Ok(report) => Action::Intervention(Box::new(with_origin(report, origin))),
                Err(_) => Action::Ignore,
            }
        }
        // `Stop`은 개입 알림이 아니라 살아 있음 신호다 — 응답이 끝날 때마다
        // 울리므로 알림으로 띄우면 소음이 된다. `SubagentStop`은 세션
        // 수명과 무관해 아무 보고도 하지 않는다.
        _ => match map_agent_session_payload(payload, agent, origin) {
            Some(report) => Action::AgentSession(Box::new(report)),
            None => Action::Ignore,
        },
    }
}

/// 개입 보고에 출처(PTY 환경 변수·조상 pid)를 싣는다 — 데몬이 어느 터미널의
/// 승인 요청인지 가려 자동 입력을 멈추게 한다. 형식이 어긋난 값은 싣지 않는다.
fn with_origin(mut report: InterventionReport, origin: &HookOrigin) -> InterventionReport {
    report.pty_session_id = origin
        .pty_session_id
        .as_deref()
        .filter(|id| SessionId::parse(id).is_ok())
        .map(str::to_string);
    report.workload_id = origin
        .workload_id
        .as_deref()
        .filter(|id| WorkloadId::parse(id).is_ok())
        .map(str::to_string);
    report.ancestor_pids = origin
        .ancestor_pids
        .iter()
        .copied()
        .take(term_contracts::intervention::limits::ANCESTOR_PIDS_MAX)
        .collect();
    report
}

/// 이 에이전트의 신호 출처 라벨(계약 `AgentSessionReport.source`).
fn hook_source(agent: &str) -> String {
    match agent {
        "claude" => "claude-code-hook".to_string(),
        other => format!("{other}-hook"),
    }
}

/// hook 이벤트 이름 + `source`(SessionStart 전용) → 세션 수명 이벤트.
fn map_event(hook_event: &str, start_source: Option<&str>) -> Option<AgentSessionEvent> {
    match hook_event {
        "SessionStart" => Some(match start_source.unwrap_or("startup") {
            // compact는 같은 대화를 이어 가는 것이므로 재개로 본다.
            "resume" | "compact" => AgentSessionEvent::Resume,
            "clear" => AgentSessionEvent::Clear,
            _ => AgentSessionEvent::Start,
        }),
        "SessionEnd" => Some(AgentSessionEvent::End),
        "UserPromptSubmit" => Some(AgentSessionEvent::Prompt),
        "Stop" => Some(AgentSessionEvent::Stop),
        _ => None,
    }
}

/// hook 페이로드 → [`AgentSessionReport`]. 세션 이벤트가 아니거나 세션
/// id가 없거나 계약 검증에 걸리면 `None`이다(잘라 쓰지 않는다).
fn map_agent_session_payload(
    payload: &serde_json::Value,
    agent: &str,
    origin: &HookOrigin,
) -> Option<AgentSessionReport> {
    let hook_event = payload.get("hook_event_name").and_then(|v| v.as_str())?;
    let start_source = payload.get("source").and_then(|v| v.as_str());
    let event = match (agent, hook_event) {
        ("opencode", "SubscriptionLimit") => AgentSessionEvent::Quota,
        ("kimi", "StopFailure") => {
            let message = payload["error_message"]
                .as_str()
                .unwrap_or("")
                .to_ascii_lowercase();
            if [
                "5-hour usage limit",
                "7-day usage limit",
                "weekly (7-day) usage limit",
                "weekly usage limit",
                "monthly usage limit",
                "usage_limit_reached",
            ]
            .iter()
            .any(|marker| message.contains(marker))
            {
                AgentSessionEvent::Quota
            } else {
                AgentSessionEvent::Stop
            }
        }
        ("kimi", "TurnStarted") => AgentSessionEvent::Prompt,
        // Kimi의 차례 시작은 위의 `TurnStarted`가 알린다 — 이것은 스웜 알림을 받는 길로만 쓴다.
        ("kimi", "UserPromptSubmit") => return None,
        _ => map_event(hook_event, start_source)?,
    };

    // Claude는 `session_id`, Codex의 일부 이벤트는 `thread_id`를 쓴다.
    let session_id = ["session_id", "thread_id", "sessionId"]
        .iter()
        .find_map(|key| payload.get(*key).and_then(|v| v.as_str()))?;

    let report = AgentSessionReport {
        agent: agent.to_string(),
        session_id: session_id.to_string(),
        event,
        cwd: text_field(payload, "cwd"),
        transcript_path: text_field(payload, "transcript_path"),
        // 형식이 어긋난 환경 변수는 통째로 버린다 — 그 근거만 포기하면
        // 되지 보고 전체를 버릴 이유는 없다(조상 pid 대조가 남는다).
        pty_session_id: origin
            .pty_session_id
            .as_deref()
            .filter(|id| SessionId::parse(id).is_ok())
            .map(str::to_string),
        workload_id: origin
            .workload_id
            .as_deref()
            .filter(|id| WorkloadId::parse(id).is_ok())
            .map(str::to_string),
        ancestor_pids: origin.ancestor_pids.clone(),
        source: hook_source(agent),
    };
    report.validate().ok()?;
    Some(report)
}

fn text_field(payload: &serde_json::Value, key: &str) -> Option<String> {
    let text = payload.get(key)?.as_str()?;
    (!text.is_empty()).then(|| text.to_string())
}

// ---------------------------------------------------------------------------
// RPC 배선

/// 연결 → hello(control) → 요청 → 응답. 컨트롤 연결은 브로드캐스트
/// 이벤트도 받으므로 "다음 한 프레임"이 응답이라고 가정할 수 없다 —
/// 요청 id와 일치하는 프레임이 올 때까지 읽는다(상한 64프레임).
///
/// 읽기에는 타임아웃이 걸려 있다([`RPC_READ_TIMEOUT`]/[`RPC_DEADLINE`]).
/// 시간이 넘으면 다른 모든 실패와 똑같이 stderr 한 줄로 끝난다(종료 코드는
/// 언제나 0이다) — 데몬이 느린 것 때문에 CLI가 멈추면 안 된다.
pub fn send_rpc(
    data_dir: &std::path::Path,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    // 원격 관리 CLI는 기존처럼 각 응답에 별도 기한을 준다.
    send_rpc_inner(data_dir, method, params, None)
}

fn send_rpc_inner(
    data_dir: &std::path::Path,
    method: &str,
    params: serde_json::Value,
    shared_budget: Option<Duration>,
) -> Result<serde_json::Value, String> {
    let paths = Paths::init(data_dir).map_err(|e| format!("data dir: {e}"))?;
    // Dial what the daemon published in `runtime/endpoint`. Recomputing the
    // name here would name a pipe nobody serves once the Windows pipe name
    // carries a per-start random suffix (2026-09-17 audit, 1차 #3).
    let endpoint = paths.published_endpoint().ok_or_else(|| {
        "daemon endpoint file missing — 데몬이 실행 중인지 확인하세요".to_string()
    })?;
    let token = paths.read_token();
    let mut stream = SyncStream::connect(&endpoint)
        .map_err(|e| format!("daemon connect ({endpoint}): {e} — 데몬이 실행 중인지 확인하세요"))?;
    let hello_id = format!("hook-{}", std::process::id());
    let hello = serde_json::json!({
        "v": rpc::PROTOCOL_VERSION,
        "id": hello_id,
        "method": methods::HELLO,
        "params": {
            "client_id": format!("iyagi-hook-{}", std::process::id()),
            "token": token,
            "role": HelloRole::Control,
        },
    });
    write_frame(&mut stream, &hello)?;
    let shared_deadline = shared_budget.map(|budget| Instant::now() + budget);
    let deadline = || shared_deadline.unwrap_or_else(|| Instant::now() + RPC_DEADLINE);
    read_reply(&mut stream, &hello_id, deadline())?;

    let request_id = format!("hook-r-{}", std::process::id());
    let request = serde_json::json!({
        "v": rpc::PROTOCOL_VERSION,
        "id": request_id,
        "method": method,
        "params": params,
    });
    write_frame(&mut stream, &request)?;
    read_reply(&mut stream, &request_id, deadline())
}

// decode_frame은 헤더와 본문을 따로 읽는다. 부분 읽기마다 남은 시간만 쓴다.
struct ReplyReader<'a> {
    stream: &'a mut SyncStream,
    deadline: Instant,
}

impl Read for ReplyReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        let timeout = remaining.min(RPC_READ_TIMEOUT);
        #[cfg(not(target_os = "macos"))]
        self.stream.set_read_timeout(Some(timeout))?;
        #[cfg(target_os = "macos")]
        if let Err(err) = self.stream.set_read_timeout(Some(timeout)) {
            // macOS may reject SO_RCVTIMEO after peer close even when the
            // complete reply is queued. Never fall back to an unbounded read.
            if err.raw_os_error() == Some(libc::EINVAL) {
                return self.stream.read_buffered(buf);
            }
            return Err(err);
        }
        self.stream.read(buf)
    }
}

/// 이벤트 프레임이 섞여 들어와도 요청 id가 일치하는 응답을 찾아 반환한다.
/// 프레임 수(64)와 시간([`RPC_DEADLINE`]) 둘 다로 막는다 — 이벤트가 쏟아지는
/// 데몬에 hook(그리고 CLI)이 붙들리면 안 된다.
fn read_reply(
    stream: &mut SyncStream,
    id: &str,
    deadline: Instant,
) -> Result<serde_json::Value, String> {
    let mut reader = ReplyReader { stream, deadline };
    for _ in 0..64 {
        let frame = rpc::decode_frame(&mut reader);
        if Instant::now() >= deadline {
            return Err("no reply matching request id before RPC deadline".to_string());
        }
        let frame = frame.map_err(|e| format!("frame decode: {e}"))?;
        if frame.get("id").and_then(|v| v.as_str()) == Some(id) {
            return Ok(frame);
        }
    }
    Err("no reply matching request id within 64 frames".to_string())
}

fn write_frame(stream: &mut SyncStream, value: &serde_json::Value) -> Result<(), String> {
    let bytes = rpc::encode_frame(value).map_err(|e| format!("frame encode: {e}"))?;
    stream
        .write_all(&bytes)
        .map_err(|e| format!("write: {e}"))?;
    stream.flush().map_err(|e| format!("flush: {e}"))
}

/// hook 페이로드 → InterventionReport. 매핑은 라벨링일 뿐 자동 행동이
/// 아니며, 값은 원문에서만 만든다(길면 잘랐다고 표시).
fn map_hook_payload(
    payload: &serde_json::Value,
    source: &str,
) -> Result<InterventionReport, String> {
    let event = payload
        .get("hook_event_name")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let message = payload
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let cwd = payload.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
    let notification_type = notification_type_field(payload);

    let kind = match event {
        "Notification" | "PermissionRequest" => {
            // quota 재개 계열은 문구에 "allow"·"proceed"가 섞여 나와도
            // 승인 요청이 아니다 — 문구 휴리스틱보다 CLI가 단 종류를 믿는다.
            if notification_type
                .as_deref()
                .is_some_and(|t| t.starts_with("quota_auto_resume"))
            {
                InterventionKind::Notification
            } else if looks_like_permission(message) {
                InterventionKind::Permission
            } else {
                InterventionKind::Notification
            }
        }
        _ => InterventionKind::Notification,
    };

    let title = if !message.trim().is_empty() {
        bound(message.trim(), 200)
    } else {
        bound(
            match event {
                "" => "CLI hook 신호".to_string(),
                other => format!("{other} hook"),
            }
            .as_str(),
            200,
        )
    };

    // 세션 단서: 가능하면 CLI 세션 id — 같은 cwd에 파인 여럿이 있을 때
    // 올바른 pane으로 연결한다. 형식이 어긋난 id는 통째로 버리고 cwd로
    // 되돌아간다(값을 지어내지 않는다).
    let agent_session_id = ["session_id", "thread_id", "sessionId"]
        .iter()
        .find_map(|key| payload.get(*key).and_then(|v| v.as_str()))
        .filter(|id| term_contracts::agent_session::valid_session_id(id));

    // 멱등 키: 페이로드 내용 해시 — hook 재시도·에이전트 재실행이 같은
    // 알림을 두 번 띄우지 않게 한다. 종류·세션 id까지 넣어 같은 cwd와
    // 문구를 공유하는 두 세션이 한 알림으로 병합되지 않게 한다. 프롬프트 id
    // (Claude 공통 필드: 처리 중인 사용자 프롬프트의 UUID)도 넣는다 — 재시도는
    // 같은 값을 싣지만, 다음 턴에 같은 문구로 뜬 승인 요청은 새 알림이 된다.
    // 서브에이전트 id(공통 필드 agent_id)도 넣어, 나란히 도는 서브에이전트가
    // 같은 문구로 묻는 요청을 하나로 합치지 않는다.
    // shortcut: 한 에이전트가 한 턴 안에서 같은 문구로 두 번 물은 요청은 여전히
    // 한 알림이다 — Notification 페이로드에 요청별 id(tool_use_id 등)가 생기면 넣는다.
    let prompt_id = payload.get("prompt_id").and_then(|v| v.as_str());
    let subagent_id = payload.get("agent_id").and_then(|v| v.as_str());
    let report_id = deterministic_id(
        event,
        message,
        cwd,
        notification_type.as_deref(),
        agent_session_id,
        prompt_id,
        subagent_id,
    );

    Ok(InterventionReport {
        report_id,
        kind,
        title,
        detail: if cwd.is_empty() {
            None
        } else {
            Some(bound(cwd, 2000))
        },
        session_hint: agent_session_id
            .map(str::to_string)
            .or_else(|| (!cwd.is_empty()).then(|| bound(cwd, 4096))),
        notification_type,
        source: source.to_string(),
        pty_session_id: None,
        workload_id: None,
        ancestor_pids: Vec::new(),
    })
}

/// Notification 페이로드의 `notification_type` — CLI가 분류한 알림 종류
/// 원문(예: Claude의 `quota_auto_resume_stale`). 어휘는 CLI 것이므로 열거로
/// 동결하지 않고, 계약이 허용하는 `[a-z0-9_]{1,64}`만 그대로 통과시킨다.
/// 어긋나면 잘라 쓰지 않고 버린다 — 종류 라벨을 지어내지 않는다.
fn notification_type_field(payload: &serde_json::Value) -> Option<String> {
    let text = payload.get("notification_type")?.as_str()?.trim();
    let valid = !text.is_empty()
        && text.len() <= term_contracts::intervention::limits::NOTIFICATION_TYPE_MAX
        && text
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    valid.then(|| text.to_string())
}

/// 승인 문구 휴리스틱(라벨링 전용). 원문 키워드만 본다.
fn looks_like_permission(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("permission")
        || lower.contains("approve")
        || lower.contains("allow")
        || lower.contains("do you want")
        || lower.contains("proceed")
}

fn bound(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    // "…"(UTF-8 3바이트)를 포함해 상한 안에 들어가게 자른다.
    // char 경계에서 자른다(바이트 중간 절단 방지).
    let mut end = max.saturating_sub(3);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

fn deterministic_id(
    event: &str,
    message: &str,
    cwd: &str,
    notification_type: Option<&str>,
    agent_session_id: Option<&str>,
    prompt_id: Option<&str>,
    subagent_id: Option<&str>,
) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (
        event,
        message,
        cwd,
        notification_type,
        agent_session_id,
        prompt_id,
        subagent_id,
    )
        .hash(&mut hasher);
    format!("hook-{:016x}", hasher.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLAUDE_SOURCE: &str = "claude-code-hook";
    const SESSION: &str = "7db2598e-c360-48fe-a2d5-0240993c9f7a";

    #[test]
    fn a_daemon_older_than_file_claims_does_not_block_edits() {
        let old = r#"daemon rejected: {"code":"INVALID_ARGUMENT","message":"unknown method \"swarm.claim\""}"#;
        assert!(predates_claims(&Err(old.to_string())));
        assert!(!predates_claims(&Err(
            "daemon rejected: {\"code\":\"INTERNAL\"}".to_string()
        )));
        assert!(!predates_claims(&Ok(
            serde_json::json!({ "result": { "claimed": false } })
        )));
    }

    /// 거절 규칙: 막히는 Claude 도구 호출은 그 답만 돌아오고, 허용된 호출·다른 CLI·
    /// 다른 이벤트에는 아무 답도 없다.
    #[test]
    fn a_denied_claude_tool_call_gets_the_policy_reply_and_nothing_else_does() {
        let home = std::path::Path::new("/users/me");
        let denied = serde_json::json!({
            "hook_event_name": "PreToolUse",
            "tool_name": "Bash",
            "tool_input": { "command": "cat /users/me/.ssh/id_rsa" },
            "cwd": "/repo",
        });
        let reply = tool_policy_reply(&denied, "claude", home).expect("denied");
        assert!(reply.contains("\"permissionDecision\":\"deny\""));
        assert!(tool_policy_reply(&denied, "codex", home).is_none());
        let allowed = serde_json::json!({
            "hook_event_name": "PreToolUse",
            "tool_name": "Read",
            "tool_input": { "file_path": "/repo/src/lib.rs" },
            "cwd": "/repo",
        });
        assert!(tool_policy_reply(&allowed, "claude", home).is_none());
        let other = serde_json::json!({ "hook_event_name": "PostToolUse", "tool_name": "Read" });
        assert!(tool_policy_reply(&other, "claude", home).is_none());
    }

    fn origin() -> HookOrigin {
        HookOrigin {
            pty_session_id: None,
            workload_id: None,
            ancestor_pids: Vec::new(),
        }
    }

    fn session_report(payload: &serde_json::Value, origin: &HookOrigin) -> AgentSessionReport {
        session_report_of("claude", payload, origin)
    }

    #[test]
    fn handoff_quota_requires_an_explicit_provider_failure() {
        let origin = origin();
        for (message, event) in [
            (
                "You’ve reached your 5-hour usage limit.",
                AgentSessionEvent::Quota,
            ),
            ("weekly (7-day) usage limit", AgentSessionEvent::Quota),
            (
                "monthly usage limit for this billing cycle",
                AgentSessionEvent::Quota,
            ),
            ("concurrent request limit", AgentSessionEvent::Stop),
            ("429 Too many requests", AgentSessionEvent::Stop),
        ] {
            let payload = serde_json::json!({"hook_event_name":"StopFailure","error_message":message,"session_id":"abc"});
            assert_eq!(
                map_agent_session_payload(&payload, "kimi", &origin)
                    .unwrap()
                    .event,
                event
            );
        }
        let payload = serde_json::json!({"hook_event_name":"SubscriptionLimit","session_id":"abc"});
        assert_eq!(
            map_agent_session_payload(&payload, "opencode", &origin)
                .unwrap()
                .event,
            AgentSessionEvent::Quota
        );
        assert!(map_agent_session_payload(&payload, "claude", &origin).is_none());
    }

    /// 승인 알림은 출처를 싣는다 — 데몬이 그 터미널의 자동 입력을 멈춘다.
    /// 형식이 어긋난 id는 싣지 않는다.
    #[test]
    fn permission_notifications_carry_their_pty_origin() {
        let payload = serde_json::json!({
            "hook_event_name": "Notification",
            "message": "Claude needs your permission to use Bash",
            "cwd": "/repo",
        });
        let pty = SessionId::generate();
        let good = HookOrigin {
            pty_session_id: Some(pty.as_str().to_string()),
            workload_id: Some("not-a-uuid".into()),
            ancestor_pids: vec![300, 20, 1],
        };
        let Action::Intervention(report) = classify(&payload, "claude", &good) else {
            panic!("permission notification must be an intervention");
        };
        assert_eq!(report.kind, InterventionKind::Permission);
        assert_eq!(report.pty_session_id.as_deref(), Some(pty.as_str()));
        assert_eq!(report.workload_id, None);
        assert_eq!(report.ancestor_pids, vec![300, 20, 1]);
        assert!(report.validate().is_ok());
        let Action::Intervention(bare) = classify(&payload, "claude", &origin()) else {
            panic!("permission notification must be an intervention");
        };
        assert!(bare.pty_session_id.is_none() && bare.ancestor_pids.is_empty());
    }

    fn session_report_of(
        agent: &str,
        payload: &serde_json::Value,
        origin: &HookOrigin,
    ) -> AgentSessionReport {
        match classify(payload, agent, origin) {
            Action::AgentSession(report) => *report,
            Action::Intervention(_) => panic!("expected a session report, got an intervention"),
            Action::Ignore => panic!("expected a session report, got Ignore"),
        }
    }

    fn is_ignored(payload: &serde_json::Value) -> bool {
        matches!(classify(payload, "claude", &origin()), Action::Ignore)
    }

    // -- 개입 알림(기존 경로) ------------------------------------------------

    #[test]
    fn notification_with_permission_wording_maps_to_permission() {
        let payload = serde_json::json!({
            "hook_event_name": "Notification",
            "message": "Claude needs your permission to use Bash",
            "cwd": "/repo"
        });
        let report = map_hook_payload(&payload, CLAUDE_SOURCE).unwrap();
        assert_eq!(report.kind, InterventionKind::Permission);
        assert_eq!(report.session_hint.as_deref(), Some("/repo"));
        assert_eq!(report.source, "claude-code-hook");
        assert!(report.validate().is_ok());
        assert!(matches!(
            classify(&payload, "claude", &origin()),
            Action::Intervention(_)
        ));
    }

    /// quota 재개 계열 알림: CLI가 단 `notification_type`을 통과시키고,
    /// 문구에 승인 단어가 섞여 있어도 종류는 Notification으로 고정한다.
    /// 세션 단서는 CLI 세션 id가 된다(같은 cwd 파인 구분).
    #[test]
    fn quota_auto_resume_stale_carries_type_and_session_hint() {
        let payload = serde_json::json!({
            "hook_event_name": "Notification",
            "notification_type": "quota_auto_resume_stale",
            "message": "Auto-resume gave up — press Enter to allow proceeding",
            "session_id": SESSION,
            "cwd": "/repo"
        });
        let report = map_hook_payload(&payload, CLAUDE_SOURCE).unwrap();
        assert_eq!(report.kind, InterventionKind::Notification);
        assert_eq!(
            report.notification_type.as_deref(),
            Some("quota_auto_resume_stale")
        );
        assert_eq!(report.session_hint.as_deref(), Some(SESSION));
        // detail은 여전히 cwd.
        assert_eq!(report.detail.as_deref(), Some("/repo"));
        assert!(report.validate().is_ok());
    }

    /// 형식이 어긋난 `notification_type`은 잘라 쓰지 않고 버린다 — 보고
    /// 자체는 여전히 유효하다(구버전·변형 페이로드 호환). 앞뒤 공백은
    /// 정리한 뒤 검증한다.
    #[test]
    fn invalid_notification_type_is_dropped_not_guessed() {
        for bad in [
            "x".repeat(65),
            "Quota Auto".to_string(),
            "stale!".to_string(),
            String::new(),
        ] {
            let payload = serde_json::json!({
                "hook_event_name": "Notification",
                "notification_type": bad,
                "message": "waiting",
                "cwd": "/repo"
            });
            let report = map_hook_payload(&payload, CLAUDE_SOURCE).unwrap();
            assert_eq!(report.notification_type, None, "dropped: {bad:?}");
            assert!(report.validate().is_ok());
        }
        let padded = serde_json::json!({
            "hook_event_name": "Notification",
            "notification_type": "  quota_auto_resume_stale  ",
            "message": "waiting",
            "cwd": "/repo"
        });
        let report = map_hook_payload(&padded, CLAUDE_SOURCE).unwrap();
        assert_eq!(
            report.notification_type.as_deref(),
            Some("quota_auto_resume_stale")
        );
    }

    /// 같은 cwd·문구를 공유하는 두 세션은 서로 다른 알림이어야 한다 —
    /// 멱등 키에 세션 id가 들어가 한쪽이 묻히지 않게 한다.
    #[test]
    fn distinct_agent_sessions_do_not_merge_on_shared_cwd() {
        let mk = |session: &str| {
            serde_json::json!({
                "hook_event_name": "Notification",
                "notification_type": "quota_auto_resume_stale",
                "message": "waiting",
                "session_id": session,
                "cwd": "/repo"
            })
        };
        let a =
            map_hook_payload(&mk("7db2598e-c360-48fe-a2d5-0240993c9f7a"), CLAUDE_SOURCE).unwrap();
        let b =
            map_hook_payload(&mk("8ac36a9f-d471-59af-b3e6-1351aa4adb8b"), CLAUDE_SOURCE).unwrap();
        assert_ne!(a.report_id, b.report_id);
        // 세션 id가 없으면 여전히 내용 해시로 멱등.
        let bare = serde_json::json!({
            "hook_event_name": "Notification", "message": "waiting", "cwd": "/repo"
        });
        assert_eq!(
            map_hook_payload(&bare, CLAUDE_SOURCE).unwrap().report_id,
            map_hook_payload(&bare, CLAUDE_SOURCE).unwrap().report_id
        );
    }

    /// `Stop`은 더 이상 개입 알림이 아니다 — 응답이 끝날 때마다 울려
    /// 알림 서랍을 채우던 소음을 끊었다. 대신 세션 살아 있음 신호다.
    #[test]
    fn stop_is_a_session_liveness_signal_and_idle_notification_survives() {
        let stop = serde_json::json!({
            "hook_event_name": "Stop", "cwd": "/repo", "session_id": SESSION
        });
        let report = session_report(&stop, &origin());
        assert_eq!(report.event, AgentSessionEvent::Stop);
        assert_eq!(report.cwd.as_deref(), Some("/repo"));

        // SubagentStop은 세션 수명과 무관하므로 아무 보고도 하지 않는다.
        assert!(is_ignored(&serde_json::json!({
            "hook_event_name": "SubagentStop", "session_id": SESSION
        })));

        let idle = serde_json::json!({ "hook_event_name": "Notification", "message": "waiting for input" });
        let report = map_hook_payload(&idle, CLAUDE_SOURCE).unwrap();
        assert_eq!(report.kind, InterventionKind::Notification);
        assert!(report.validate().is_ok());
    }

    #[test]
    fn same_payload_dedups_and_oversize_title_is_marked_truncated() {
        let payload =
            serde_json::json!({ "hook_event_name": "Notification", "message": "x".repeat(500) });
        let a = map_hook_payload(&payload, CLAUDE_SOURCE).unwrap();
        let b = map_hook_payload(&payload, CLAUDE_SOURCE).unwrap();
        assert_eq!(a.report_id, b.report_id);
        assert!(a.title.ends_with('…'));
        assert!(a.title.len() <= 201);
        assert!(a.validate().is_ok());
    }

    /// 같은 문구의 승인 요청이라도 다음 프롬프트에서 뜬 것은 새 알림이다.
    /// 같은 이벤트의 재시도는 같은 prompt_id를 실어 데몬의 멱등 링에서 계속
    /// 걸러진다.
    #[test]
    fn same_wording_in_a_later_prompt_is_a_new_report() {
        let ask = |prompt_id: &str| {
            serde_json::json!({
                "hook_event_name": "Notification",
                "message": "Claude needs your permission to use Bash",
                "notification_type": "permission_prompt",
                "session_id": SESSION,
                "cwd": "/work",
                "prompt_id": prompt_id,
            })
        };
        let first_prompt = "0b6f1c2e-6d1a-4d3e-9a51-2f0c6a7b8c91";
        let next_prompt = "5a2d9e40-1f3b-4c6d-8e7f-90a1b2c3d4e5";
        let mut ring = crate::state::InterventionRing::new();
        let mut deliver = |prompt_id: &str| {
            let report = map_hook_payload(&ask(prompt_id), CLAUDE_SOURCE).unwrap();
            assert!(report.validate().is_ok());
            ring.insert(term_contracts::InterventionNotice {
                report,
                reported_at: "2026-12-10T00:00:00.000Z".into(),
            })
        };
        assert!(deliver(first_prompt), "the first request notifies");
        assert!(!deliver(first_prompt), "a retry of it is deduplicated");
        assert!(
            deliver(next_prompt),
            "the same wording in the next prompt notifies"
        );
        assert!(!deliver(next_prompt), "and its retry is deduplicated too");
    }

    /// 같은 턴에서 나란히 도는 서브에이전트 둘이 같은 문구로 승인을 물으면 둘 다
    /// 알린다. 한 서브에이전트 요청의 재시도는 계속 하나로 합쳐진다.
    #[test]
    fn parallel_subagents_asking_the_same_thing_are_separate_reports() {
        let ask = |agent_id: Option<&str>| {
            let mut payload = serde_json::json!({
                "hook_event_name": "Notification",
                "message": "Claude needs your permission to use Bash",
                "notification_type": "permission_prompt",
                "session_id": SESSION,
                "cwd": "/work",
                "prompt_id": "0b6f1c2e-6d1a-4d3e-9a51-2f0c6a7b8c91",
            });
            if let Some(agent_id) = agent_id {
                payload["agent_id"] = agent_id.into();
            }
            map_hook_payload(&payload, CLAUDE_SOURCE).unwrap().report_id
        };
        assert_eq!(ask(Some("agent-a1")), ask(Some("agent-a1")));
        assert_ne!(ask(Some("agent-a1")), ask(Some("agent-b2")));
        assert_ne!(ask(Some("agent-a1")), ask(None));
        assert_eq!(ask(None), ask(None));
    }

    #[test]
    fn empty_payload_still_produces_a_valid_report() {
        let report = map_hook_payload(&serde_json::json!({}), CLAUDE_SOURCE).unwrap();
        assert!(report.validate().is_ok());
        assert_eq!(report.kind, InterventionKind::Notification);
        // 다만 라우팅에서는 이벤트 이름이 없으므로 아무것도 보내지 않는다.
        assert!(is_ignored(&serde_json::json!({})));
    }

    // -- 세션 수명 이벤트 ----------------------------------------------------

    #[test]
    fn session_start_source_selects_start_resume_or_clear() {
        for (source, expected) in [
            (None, AgentSessionEvent::Start),
            (Some("startup"), AgentSessionEvent::Start),
            (Some("resume"), AgentSessionEvent::Resume),
            (Some("compact"), AgentSessionEvent::Resume),
            (Some("clear"), AgentSessionEvent::Clear),
            (Some("something-new"), AgentSessionEvent::Start),
        ] {
            assert_eq!(
                map_event("SessionStart", source),
                Some(expected),
                "{source:?}"
            );
        }
        assert_eq!(map_event("SessionEnd", None), Some(AgentSessionEvent::End));
        assert_eq!(
            map_event("UserPromptSubmit", None),
            Some(AgentSessionEvent::Prompt)
        );
        assert_eq!(map_event("Stop", None), Some(AgentSessionEvent::Stop));
        for unknown in ["SubagentStop", "PreToolUse", "", "Notification"] {
            assert_eq!(map_event(unknown, None), None, "{unknown:?}");
        }
    }

    #[test]
    fn env_identifiers_ride_along_and_bad_ones_are_dropped() {
        let payload = serde_json::json!({
            "hook_event_name": "SessionStart",
            "source": "resume",
            "session_id": SESSION,
            "transcript_path": "/tmp/t.jsonl",
            "cwd": "/repo",
        });
        let pty = SessionId::generate();
        let workload = WorkloadId::generate();
        let good = HookOrigin {
            pty_session_id: Some(pty.as_str().to_string()),
            workload_id: Some(workload.as_str().to_string()),
            ancestor_pids: vec![100, 10, 1],
        };
        let report = session_report(&payload, &good);
        assert_eq!(report.event, AgentSessionEvent::Resume);
        assert_eq!(report.session_id, SESSION);
        assert_eq!(report.pty_session_id.as_deref(), Some(pty.as_str()));
        assert_eq!(report.workload_id.as_deref(), Some(workload.as_str()));
        assert_eq!(report.ancestor_pids, vec![100, 10, 1]);
        assert_eq!(report.transcript_path.as_deref(), Some("/tmp/t.jsonl"));
        assert_eq!(report.source, "claude-code-hook");

        // UUID가 아닌 환경 값은 버리되 보고 자체는 살린다(조상 pid가 남는다).
        let junk = HookOrigin {
            pty_session_id: Some("not-a-uuid".into()),
            workload_id: Some(String::new()),
            ancestor_pids: vec![7],
        };
        let report = session_report(&payload, &junk);
        assert_eq!(report.pty_session_id, None);
        assert_eq!(report.workload_id, None);
        assert_eq!(report.ancestor_pids, vec![7]);
        assert!(report.validate().is_ok());
    }

    #[test]
    fn session_id_falls_back_to_thread_id_and_camel_case() {
        for key in ["session_id", "thread_id", "sessionId"] {
            let payload = serde_json::json!({
                "hook_event_name": "SessionEnd", key: SESSION, "reason": "exit"
            });
            let report = session_report(&payload, &origin());
            assert_eq!(report.session_id, SESSION, "{key}");
            assert_eq!(report.event, AgentSessionEvent::End);
        }
    }

    #[test]
    fn missing_or_hostile_session_ids_do_nothing() {
        // id 없음.
        assert!(is_ignored(
            &serde_json::json!({"hook_event_name": "SessionStart"})
        ));
        // 경로 문자가 든 id는 계약 검증에서 걸린다.
        assert!(is_ignored(&serde_json::json!({
            "hook_event_name": "SessionStart", "session_id": "../../etc/passwd"
        })));
        // 상한을 넘는 id.
        assert!(is_ignored(&serde_json::json!({
            "hook_event_name": "SessionStart", "session_id": "x".repeat(129)
        })));
        // 제어 문자가 든 cwd는 보고 전체를 거절한다(자르지 않는다).
        assert!(is_ignored(&serde_json::json!({
            "hook_event_name": "SessionStart", "session_id": SESSION, "cwd": "bad\ncwd"
        })));
        // 모르는 이벤트.
        assert!(is_ignored(&serde_json::json!({
            "hook_event_name": "PreToolUse", "session_id": SESSION
        })));
    }

    /// Codex 0.154의 hook은 Claude Code와 **같은 envelope**를 보낸다(필드
    /// 이름까지). 실제 페이로드를 고정해 둬 매핑이 어긋나면 여기서 걸린다.
    #[test]
    fn codex_hook_payloads_map_to_start_and_end_with_the_codex_source() {
        let start = serde_json::json!({
            "session_id": SESSION,
            "transcript_path": "/Users/x/.codex/sessions/2026/09/13/rollout-2026-09-13T01-02-03-7db2598e-c360-48fe-a2d5-0240993c9f7a.jsonl",
            "cwd": "/Users/x/project/iyagi",
            "hook_event_name": "SessionStart",
            "source": "startup",
            "model": "gpt-5.6-codex",
            "permission_mode": "auto",
        });
        let report = session_report_of("codex", &start, &origin());
        assert_eq!(report.agent, "codex");
        assert_eq!(report.source, "codex-hook");
        assert_eq!(report.event, AgentSessionEvent::Start);
        assert_eq!(report.session_id, SESSION);
        assert_eq!(report.cwd.as_deref(), Some("/Users/x/project/iyagi"));
        assert!(report.transcript_path.is_some(), "경로는 검증·표시용으로만");
        assert!(report.validate().is_ok());
        // `model`·`permission_mode`는 계약에 없다 — 세션 기록으로 옮기지 않는다.
        let encoded = serde_json::to_string(&report).unwrap();
        assert!(!encoded.contains("permission_mode"), "{encoded}");
        assert!(!encoded.contains("gpt-5.6-codex"), "{encoded}");

        let end = serde_json::json!({
            "session_id": SESSION,
            "cwd": "/Users/x/project/iyagi",
            "hook_event_name": "SessionEnd",
            "reason": "exit",
        });
        let report = session_report_of("codex", &end, &origin());
        assert_eq!(report.event, AgentSessionEvent::End);
        assert_eq!(report.source, "codex-hook");
        assert_eq!(report.session_id, SESSION);
        assert!(report.validate().is_ok());

        // `resume`로 다시 붙는 경우도 같은 envelope다.
        let resumed = serde_json::json!({
            "session_id": SESSION,
            "cwd": "/Users/x/project/iyagi",
            "hook_event_name": "SessionStart",
            "source": "resume",
        });
        assert_eq!(
            session_report_of("codex", &resumed, &origin()).event,
            AgentSessionEvent::Resume
        );
    }

    /// hook은 CLI를 붙들고 돌기 때문에 읽기 상한이 짧고 유한해야 한다.
    #[test]
    fn rpc_timeouts_stay_short_and_bounded() {
        assert_eq!(RPC_READ_TIMEOUT, Duration::from_secs(3));
        assert!(RPC_DEADLINE >= RPC_READ_TIMEOUT);
        assert!(RPC_DEADLINE <= Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn hook_replies_share_one_deadline_even_with_partial_frames() {
        use std::os::unix::net::UnixListener;

        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("rpc.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        Paths::init(dir.path())
            .unwrap()
            .write_endpoint(socket.to_str().unwrap())
            .unwrap();
        let served = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let hello = rpc::decode_frame(&mut stream).unwrap();
            let event = rpc::encode_frame(&serde_json::json!({"event": "update"})).unwrap();
            stream.write_all(&event).unwrap();
            std::thread::sleep(Duration::from_millis(300));
            let reply = rpc::encode_frame(&serde_json::json!({"id": hello["id"]})).unwrap();
            stream.write_all(&reply).unwrap();
            let request = rpc::decode_frame(&mut stream).unwrap();
            let reply = rpc::encode_frame(&serde_json::json!({"id": request["id"]})).unwrap();
            stream.write_all(&reply[..4]).unwrap();
            // 각 응답은 500ms 안에 오지만 둘을 합치면 600ms다.
            std::thread::sleep(Duration::from_millis(300));
            let _ = stream.write_all(&reply[4..]);
        });
        let result = send_rpc_inner(
            dir.path(),
            "test.method",
            serde_json::json!({}),
            Some(Duration::from_millis(500)),
        );
        served.join().unwrap();
        assert!(result.unwrap_err().contains("deadline"));
    }

    #[cfg(unix)]
    #[test]
    fn read_reply_drains_a_complete_frame_after_peer_close() {
        use std::os::unix::net::UnixListener;

        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("reply.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let mut client = SyncStream::connect(socket.to_str().unwrap()).unwrap();
        let (mut peer, _) = listener.accept().unwrap();
        let reply = serde_json::json!({"id": "final", "ok": true});
        peer.write_all(&rpc::encode_frame(&reply).unwrap()).unwrap();
        drop(peer);

        let result = read_reply(&mut client, "final", Instant::now() + RPC_DEADLINE);
        assert_eq!(result.unwrap(), reply);
    }

    /// `send_rpc` must dial the endpoint the daemon published, not a name it
    /// recomputes from the data dir: the Windows pipe name carries a per-start
    /// random suffix, so a recomputed name names a pipe nobody serves
    /// (2026-09-17 audit, 1차 #3). The sentinel socket stands in for that — it
    /// is deliberately not `Paths::main_endpoint()`.
    #[cfg(unix)]
    #[test]
    fn send_rpc_dials_the_published_endpoint_not_a_recomputed_name() {
        use std::os::unix::net::UnixListener;

        let dir = tempfile::tempdir().expect("tempdir");
        let paths = Paths::init(dir.path()).expect("init");
        let sentinel = dir.path().join("sentinel.sock");
        let sentinel = sentinel.to_string_lossy().into_owned();
        assert_ne!(sentinel, paths.main_endpoint());
        paths.write_endpoint(&sentinel).expect("write endpoint");

        let listener = UnixListener::bind(&sentinel).expect("bind sentinel");
        let served = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            // Answer each frame with a reply carrying that frame's id, which
            // is what `read_reply` waits for.
            for _ in 0..2 {
                let frame = rpc::decode_frame(&mut stream).expect("decode");
                let id = frame.get("id").and_then(|v| v.as_str()).expect("id");
                let reply = serde_json::json!({ "v": rpc::PROTOCOL_VERSION, "id": id, "ok": true });
                let bytes = rpc::encode_frame(&reply).expect("encode");
                stream.write_all(&bytes).expect("write");
                stream.flush().expect("flush");
            }
        });

        let reply = send_rpc(dir.path(), "test.method", serde_json::json!({}))
            .expect("send_rpc reaches the published endpoint");
        assert_eq!(reply.get("ok").and_then(|v| v.as_bool()), Some(true));
        served.join().expect("server thread");
    }

    #[test]
    fn the_agent_flag_picks_the_source_label() {
        assert_eq!(hook_source("claude"), "claude-code-hook");
        assert_eq!(hook_source("codex"), "codex-hook");
        let payload = serde_json::json!({
            "hook_event_name": "UserPromptSubmit", "session_id": SESSION
        });
        let report = match classify(&payload, "codex", &origin()) {
            Action::AgentSession(report) => *report,
            _ => panic!("expected a session report"),
        };
        assert_eq!(report.agent, "codex");
        assert_eq!(report.source, "codex-hook");
        assert_eq!(report.event, AgentSessionEvent::Prompt);
        assert!(report.validate().is_ok());
    }
}
