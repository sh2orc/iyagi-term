//! AI 코딩 에이전트 감시(자동 감지 베이스): 셸 세션의 PTY 루트(셸)에서
//! 프로세스 트리를 주기적으로 관찰해 claude/codex/opencode/kimi/mcode/gemini 실행을 알아낸다.
//!
//! 감지는 출력 스캐닝이 아니라 프로세스 관찰로 한다 — 테마·버전·언어와
//! 무관하게 동작한다. 결과는 `WorkloadSummary.agent`에 실려 기존
//! `workload.changed` 이벤트 흐름을 그대로 탄다(별도 이벤트·RPC 없음).
//! 관리 실행은 런치 시점에 명령 서명을 찍는다([`stamp_command_agent`]).
//! Kimi와 mcode의 빠른 시작은 이후 해당 프로세스에서 대화 ID도 확인한다.
//!
//! 감지된 프로세스마다 에이전트 **자체 세션 id**도 알아내
//! ([`crate::agent_session`]) `AgentStatus.session_*`에 싣고
//! `agent_sessions` 테이블에 남긴다(spec `02-runner.md` §8). 저장은 이
//! 감시 스레드에서 동기 스토리지 API로 한다 — 실패는 경고 한 줄이고
//! 감시는 계속 돈다(세션 기록은 편의 기능이지 실행의 전제가 아니다).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use term_contracts::agent_session::{valid_session_id, AgentSessionSource};
use term_contracts::ids::{ProcessIdentity, WorkloadId};
use term_contracts::launch::LaunchMode;
use term_contracts::snapshot::AgentStatus;
use term_contracts::state::WorkloadState;
use term_platform::proc_scan::{scan_process_trees, ProcessBrief};
use term_storage::AgentSessionUpsert;

use crate::agent_session::{self, Resolved};
use crate::state::DaemonState;

/// 감시 틱 주기. 1초면 배지 반응이 즉각적이고 sysinfo 열거(cmd/exe만)
/// 비용도 무시할 만하다.
const TICK: Duration = Duration::from_secs(1);

/// fd·잠금 디렉터리를 매 틱 다시 훑지 않도록 세션을 확인한 뒤에는 간격을 둔다.
const RERESOLVE_EVERY: u32 = 3;

/// 세션을 연속으로 이만큼 다시 알아내지 못하면 알던 값을 버린다. 레지스트리
/// 파일이 지워졌는데도(대화 종료) 예전 id를 계속 싣고 저장하면 목록에 유령
/// 대화가 `active`로 남는다. 버리고 나면 `should_reresolve`가 곧바로 다시
/// 알아보게 한다 — 잠깐 읽기가 막힌 것이라면 다음 틱에 회복한다.
const RESOLVE_FAILURE_LIMIT: u32 = 5;

/// `agent_sessions.end_reason` 코드(§8). 계약 문서의 집합과 같다.
pub(crate) const END_WORKLOAD_EXITED: &str = "workload_exited";
const END_REPLACED: &str = "replaced";

/// 한 에이전트의 감지 서명. `binaries`는 실행 파일/명령 이름 정확 일치,
/// `path_markers`는 argv·경로에 들어 있는 패키지 경로 단편(npm 설치 형태).
struct AgentSignature {
    id: &'static str,
    binaries: &'static [&'static str],
    path_markers: &'static [&'static str],
}

/// 감지 대상 서명 테이블. 새 에이전트는 여기 한 줄만 추가하면 된다.
const SIGNATURES: &[AgentSignature] = &[
    AgentSignature {
        id: "gemini",
        binaries: &["gemini"],
        path_markers: &["@google/gemini-cli/"],
    },
    AgentSignature {
        id: "claude",
        binaries: &["claude"],
        path_markers: &["@anthropic-ai/claude-code"],
    },
    AgentSignature {
        id: "codex",
        binaries: &["codex"],
        path_markers: &["@openai/codex"],
    },
    AgentSignature {
        id: "opencode",
        binaries: &["opencode"],
        path_markers: &["@opencode-ai/opencode", "/opencode-ai/"],
    },
    AgentSignature {
        id: "kimi",
        binaries: &["kimi", "kimi-code"],
        path_markers: &["@moonshot-ai/kimi-code", "/kimi-cli/"],
    },
    // MiniMax Code. 실행되면 프로세스 제목을 "minimax-code"로 바꿔 argv[0]만 남긴다
    // (exe는 node). 제목을 바꾸기 전과 npm 전역 설치본은 cli.js 경로로 잡는다. 같은
    // 패키지의 mcode-tools는 AI CLI가 아니므로 잡지 않는다.
    AgentSignature {
        id: "mcode",
        binaries: &["mcode", "minimax-code"],
        path_markers: &["@minimax-ai/code/cli.js"],
    },
];

/// 경로의 마지막 요소. `/`와 `\` 둘 다 구분자로 본다(Windows 경로가 그대로
/// 들어온다). Windows 네이티브 설치본은 `claude.exe`이므로 `.exe`(대소문자
/// 무관)만 벗긴다 — 그 밖의 확장자는 남겨 `claude.md`는 `claude`와 다른
/// 이름으로 취급해 오탐(vim claude.md 등)을 막는다.
fn file_name(path: &str) -> &str {
    exe_name(path).0
}

/// [`file_name`]과 `.exe`를 벗겼는지 여부.
fn exe_name(path: &str) -> (&str, bool) {
    let normalized = path.trim_end_matches(['/', '\\']);
    let name = match normalized.rsplit_once(['/', '\\']) {
        Some((_, name)) => name,
        None => normalized,
    };
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && ext.eq_ignore_ascii_case("exe") => (stem, true),
        _ => (name, false),
    }
}

/// `path`가 실행 파일 `binary`를 가리키는가. Windows 실행 파일(`.exe`)의
/// 이름은 대소문자를 가리지 않는다(`CLAUDE.EXE`) — 그 밖에는 정확히 같아야 한다.
pub(crate) fn names_binary(path: &str, binary: &str) -> bool {
    let (name, exe) = exe_name(path);
    name == binary || (exe && name.eq_ignore_ascii_case(binary))
}

pub(crate) fn binary_agent(path: &str) -> Option<&'static str> {
    SIGNATURES
        .iter()
        .find(|sig| sig.binaries.iter().any(|b| names_binary(path, b)))
        .map(|sig| sig.id)
}

/// Prefer the executable, then its package entry point. A handoff prompt
/// can quote paths belonging to any of the other agents.
fn process_agent(process: &ProcessBrief) -> Option<&'static str> {
    for path in process.exe.as_ref().into_iter().chain(process.cmd.first()) {
        if let Some(agent) = binary_agent(path) {
            return Some(agent);
        }
    }
    for arg in process
        .cmd
        .iter()
        .take_while(|arg| !arg.contains(['\r', '\n']))
    {
        let path = arg.replace('\\', "/");
        if let Some(sig) = SIGNATURES
            .iter()
            .find(|sig| sig.path_markers.iter().any(|m| path.contains(m)))
        {
            return Some(sig.id);
        }
    }
    None
}

/// 트리에서 첫 번째로 일치하는 에이전트를 찾는다. 트리는 루트에서 가까운
/// 순(BFS)으로 들어 있으므로 "사용자가 실행한 것"이 먼저 잡힌다 —
/// claude가 보조 도구로 다른 에이전트를 띄워도 주인은 claude다.
pub fn detect_agent_in_tree(tree: &[ProcessBrief]) -> Option<(&'static str, u32)> {
    tree.iter()
        .find_map(|process| Some((process_agent(process)?, process.pid)))
}

/// 명령행(관리 실행의 program/argv)에서 에이전트를 찾는다.
pub fn detect_agent_in_command(program: &str, argv: &[String]) -> Option<&'static str> {
    let mut cmd = vec![program.to_string()];
    cmd.extend(argv.iter().cloned());
    let brief = ProcessBrief {
        pid: 0,
        ppid: 0,
        name: file_name(program).to_string(),
        exe: Some(program.to_string()),
        cmd,
    };
    process_agent(&brief)
}

/// 실행 인수에 **선지정된** 에이전트 세션 id(`claude --resume <id>`,
/// `claude --session-id <id>`, `codex resume <id>`, OpenCode·Kimi·mcode의 `--session <id>`). 판정은 계약의
/// [`valid_session_id`] 하나만 쓴다 — 그 규칙이 첫 글자를 영숫자로 못 박고
/// 있으므로 값이 아니라 다음 플래그인 경우(예: `codex resume --last`)도
/// 여기서 함께 걸린다.
pub fn session_id_from_argv(agent: &str, argv: &[String]) -> Option<String> {
    // Fork creates a different conversation; the plugin will report its new ID.
    if agent == "opencode"
        && argv
            .iter()
            .take_while(|arg| arg.as_str() != "--")
            .any(|arg| arg == "--fork" || arg == "--fork=true")
    {
        return None;
    }
    let takes_value = |flag: &str| -> bool {
        match flag {
            "--session-id" => agent == "claude" || agent == "codex",
            "--session" => matches!(agent, "opencode" | "kimi" | "mcode"),
            "-s" => agent == "opencode",
            "-S" => agent == "kimi",
            "--resume" | "-r" => matches!(agent, "claude" | "kimi"),
            "resume" => agent == "codex",
            _ => false,
        }
    };
    let mut args = argv.iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            break;
        }
        // `--flag=value` 형태도 받는다.
        if let Some((flag, value)) = arg.split_once('=') {
            if takes_value(flag) && valid_session_id(value) {
                return Some(value.to_string());
            }
            continue;
        }
        if !takes_value(arg) {
            continue;
        }
        // 플래그가 argv의 마지막이면 값이 없다 — 더 볼 것도 없다.
        let value = args.next()?;
        if valid_session_id(value) {
            return Some(value.clone());
        }
    }
    None
}

/// 관리 실행: 런치 확정 시점에 명령 서명으로 에이전트를 찍어 둔다.
/// `pid`는 Unix에서 exec 후 목표와 같은 PTY 첫 자식이다(Windows 헬퍼는
/// 목표를 기다리기만 해서 0을 전달한다).
///
/// 인수로 세션을 선지정했으면(`--resume`/`--session-id`/`resume`) 그 id를
/// 출처 `launch`로 곧바로 싣고 기록한다 — 관찰을 기다릴 필요가 없다(§8).
pub fn stamp_command_agent(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    program: &str,
    argv: &[String],
    pid: u32,
) {
    stamp_launch(state, workload_id, program, argv, pid, true);
}

/// `confirmed`가 아니면 명령만 보고 한 임시 식별이다: `agent`가 아니라 `launch_stamp`에 적어 화면에만
/// 알리고, 감시가 그 CLI를 트리에서 보면 `agent`로 옮긴다.
fn stamp_launch(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    program: &str,
    argv: &[String],
    pid: u32,
    confirmed: bool,
) {
    let Some(agent) = detect_agent_in_command(program, argv) else {
        return;
    };
    let launched_session = session_id_from_argv(agent, argv);
    let Some(entry) = state.workload_entry(workload_id) else {
        return;
    };
    let (cwd, pty_session_id) = {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        let slot = if confirmed {
            &mut guard.agent
        } else {
            &mut guard.launch_stamp
        };
        if slot.as_ref().is_none_or(|a| a.agent != agent) {
            *slot = Some(AgentStatus {
                agent: agent.to_string(),
                pid,
                detected_at_ms: state.now_ms(),
                session_id: launched_session.clone(),
                session_name: None,
                session_source: launched_session
                    .as_ref()
                    .map(|_| AgentSessionSource::Launch),
                session_status: None,
                provider: None,
                model: None,
                effort: None,
                model_source: None,
                usage_limits: None,
            });
        }
        (guard.cwd.clone(), guard.session_id.clone())
    };

    if let Some(session_id) = launched_session {
        persist_upsert(
            state,
            AgentSessionUpsert {
                workload_id: workload_id.clone(),
                pty_session_id: Some(pty_session_id),
                agent: agent.to_string(),
                agent_session_id: session_id,
                cwd,
                title: None,
                // node/python 단독 실행은 CLI를 열지 못한다. 재개 시 설치 경로를 다시 찾는다.
                program: (binary_agent(program) == Some(agent)).then(|| program.to_string()),
                source: AgentSessionSource::Launch,
            },
        );
    }
}

/// 실행이 찍어 둔 대화를 감시가 트리에서 확인해 주기를 기다리는 시간. 지나도록 그 에이전트가 안
/// 보이면 전과 같이 배지를 내린다.
const LAUNCH_STAMP_GRACE_MS: u64 = 10_000;

/// 셸 실행: 이어 받을 대화를 명령에 적어 보냈으면(`--resume <id>` 등) 실행 시점에 그 대화를 찍고
/// 찍었는지 돌려준다. 감시 루프는 CLI가 자기 세션 파일을 쓴 뒤에야 id를 알아내므로, 그 몇 초 사이에
/// 새로고침한 화면이 같은 대화를 한 번 더 띄웠다. 터미널 UI의 `env -u` 런처는 벗기고 본다. id를 적지
/// 않은 실행(일반 셸·새 대화)은 찍지 않는다 — 전과 같이 감시 루프가 본 것만 싣는다.
///
/// 명령만 보고 한 임시 식별이다. 요약(스냅샷·통지)에만 싣고 데몬 안에서는 AI 터미널로 보지 않는다 —
/// 이름만 같은 프로그램에 자동 입력이 가지 않게. 감시가 그 CLI를 트리에서 보면 그때 AI 터미널이 된다.
pub fn stamp_shell_resume(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    program: &str,
    argv: &[String],
    pid: u32,
) -> bool {
    let (program, argv) = agent_session::strip_env_launcher(program, argv);
    let resumes = detect_agent_in_command(&program, &argv)
        .is_some_and(|agent| session_id_from_argv(agent, &argv).is_some());
    if resumes {
        stamp_launch(state, workload_id, &program, &argv, pid, false);
    }
    resumes
}

/// 방금 찍은 대화의 CLI가 아직 제 모습(실행 파일 이름·프로세스 제목)을 갖추지 못해 트리에서 안 보일
/// 뿐인가. [`LAUNCH_STAMP_GRACE_MS`] 동안은 그렇게 본다.
fn launch_stamp_pending(state: &Arc<DaemonState>, workload_id: &WorkloadId, now: u64) -> bool {
    state.workload_entry(workload_id).is_some_and(|entry| {
        let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .launch_stamp
            .as_ref()
            .is_some_and(|stamp| now.saturating_sub(stamp.detected_at_ms) < LAUNCH_STAMP_GRACE_MS)
    })
}

/// 감시 루프: 1초마다 살아 있는 셸 세션의 트리를 훑고 변화가 있을 때만
/// `workload.changed`를 쏜다.
/// Supervised loop body (`supervisor::spawn_supervised`).
pub fn run(state: Arc<DaemonState>) {
    // 종료 신호 수신기와 관찰 캐시는 루프 밖에서 한 번만 만든다(재시작마다
    // 새로 만든다 — 캐시는 다음 틱에 다시 채워진다).
    let shutdown = state.shutdown.subscribe();
    let mut watched: HashMap<WorkloadId, Watched> = HashMap::new();
    let mut heavy = HashMap::new();
    loop {
        if *shutdown.borrow() {
            return;
        }
        tick(&state, &mut watched, &mut heavy);
        std::thread::sleep(TICK);
    }
}

/// 한 워크로드에서 지금 보고 있는 에이전트(틱 사이에 살아남는 상태).
struct Watched {
    agent: String,
    pid: u32,
    /// 마지막으로 알아낸 세션. 아직 못 알아냈으면 `None`.
    resolved: Option<Resolved>,
    /// [`resolved`](Self::resolved)가 있는데 재확인이 연속으로 실패한 횟수.
    /// [`RESOLVE_FAILURE_LIMIT`]에 닿으면 알던 값을 버린다.
    resolve_failures: u32,
    /// 세션을 알아내지 못한 틱에 에이전트가 스스로 알린 지금 상태
    /// ([`agent_session::live_status`]) — 대화가 저장되기 전(새로 띄운 세션·`/clear`
    /// 직후)에도 응답 끝 신호와 활동 표시가 돌게 한다. 알아내면 비운다.
    live_status: Option<String>,
    /// 이 (agent, pid)를 처음 본 시각. (agent, pid)가 그대로인 한 유지해
    /// 표시용 경과 시간이 흔들리지 않게 한다.
    detected_at_ms: u64,
    /// 재확인 간격 카운터.
    ticks: u32,
    /// 마지막으로 저장한 (agent, 세션 id).
    persisted: Option<(String, String)>,
    /// 그때 함께 저장한 제목.
    persisted_title: Option<String>,
    /// 현재 모델·effort 추적(`model_watch`).
    model: crate::model_watch::ModelWatch,
}

impl Watched {
    fn update_session(&mut self, resolved: Option<Resolved>, brief: &ProcessBrief) {
        if let Some(resolved) = resolved {
            self.resolved = Some(resolved);
            self.resolve_failures = 0;
            self.live_status = None;
        } else {
            if note_resolve_failure(&mut self.resolve_failures) {
                self.resolved = None;
            }
            // 저장된 대화가 없어도 Claude는 현재 상태를 알린다.
            self.live_status = agent_session::live_status(&self.agent, self.pid, brief);
        }
    }

    /// 잠금에는 Kimi hook의 작업 상태가 없다. 다른 ID의 잠금을 이번에
    /// 직접 확인한 경우에만 기존 hook 정보를 대체한다.
    fn session_for_badge(&self, previous: Option<&AgentStatus>, due: bool) -> Option<&Resolved> {
        let resolved = self.resolved.as_ref()?;
        let Some(hook) = previous.filter(|p| {
            self.agent == "kimi"
                && p.agent == self.agent
                && p.pid == self.pid
                && p.session_source == Some(AgentSessionSource::Hook)
        }) else {
            return Some(resolved);
        };
        let changed = hook.session_id.as_ref() != Some(&resolved.session_id);
        (changed && due && self.resolve_failures == 0).then_some(resolved)
    }
}

/// 출처가 **프로세스 관찰**인가(registry/lock_file). 관찰 값은 재확인이
/// 연속 실패하면 버려야 하고, hook/launch 값은 관찰이 비어 있어도 유지해야
/// 한다 — 관찰은 hook이 본 세션을 볼 수 없다.
fn observed_source(source: Option<AgentSessionSource>) -> bool {
    matches!(
        source,
        Some(AgentSessionSource::Registry) | Some(AgentSessionSource::LockFile)
    )
}

/// 재확인 실패 한 번을 센다. 연속 실패가 [`RESOLVE_FAILURE_LIMIT`]에 닿으면
/// 카운터를 되돌리고 `true`(= 알던 세션을 버려라)를 돌려준다. 한 번의 실패로
/// 버리지 않는 이유는 레지스트리 쓰기 중간·일시적인 권한 오류로도 실패하기
/// 때문이다.
fn note_resolve_failure(failures: &mut u32) -> bool {
    *failures = failures.saturating_add(1);
    if *failures >= RESOLVE_FAILURE_LIMIT {
        *failures = 0;
        return true;
    }
    false
}

/// 이번 틱에 세션을 다시 알아볼 것인가. 아직 모르면 언제나 다시 본다.
fn should_reresolve(agent: &str, resolved: bool, ticks: u32) -> bool {
    if !resolved {
        return true;
    }
    match agent {
        // 레지스트리 한 번 읽기 — 이름·상태를 살아 있게 유지한다.
        "claude" => true,
        _ => ticks.is_multiple_of(RERESOLVE_EVERY),
    }
}

/// 세션 기록을 (다시) 쓸 것인가: 세션이 처음 잡혔거나 바뀌었을 때, 그리고 같은
/// 세션에 제목이 새로 붙거나 바뀌었을 때다. Codex는 첫 질문 몇 초 뒤에야
/// `thread_name`을 남기므로 처음 저장할 때는 제목이 없다. 제목을 잠깐 못 읽은
/// 것(`None`)은 바뀐 것이 아니다.
fn needs_persist(
    persisted: Option<&(String, String)>,
    persisted_title: Option<&str>,
    key: &(String, String),
    title: Option<&str>,
) -> bool {
    persisted != Some(key) || (title.is_some() && title != persisted_title)
}

/// `detected_at_ms`를 뺀 나머지가 같은가. 감지 시각은 (agent, pid)가
/// 그대로인 한 유지되므로 브로드캐스트 판정에서 제외한다.
fn agent_status_eq(a: &AgentStatus, b: &AgentStatus) -> bool {
    a.agent == b.agent
        && a.pid == b.pid
        && a.session_id == b.session_id
        && a.session_name == b.session_name
        && a.session_source == b.session_source
        && a.session_status == b.session_status
        && a.provider == b.provider
        && a.model == b.model
        && a.effort == b.effort
        && a.model_source == b.model_source
        && a.usage_limits == b.usage_limits
}

/// 이 셸 루트를 관측해도 되는가. 루트가 아직 나가지 않았고, 스폰 시점 신원이
/// 기록되어 있고, 지금 그 pid에 있는 프로세스가 그 신원과 같은 프로세스일 때만
/// 관측한다. 죽음·재사용·조회 불가는 모두 관측 불가다(01 §1: `None`은 "일치"가
/// 아니라 "검증 불가"다).
fn shell_root_observable(
    root_exited: bool,
    shell_pid: Option<u32>,
    recorded: Option<&ProcessIdentity>,
    live: Option<&ProcessIdentity>,
) -> Option<u32> {
    if root_exited {
        return None;
    }
    let pid = shell_pid?;
    let recorded = recorded?;
    (recorded.pid == pid && live.is_some_and(|live| recorded.same_process(live))).then_some(pid)
}

/// 셸 후보를 관측 가능한 루트와 관측 불가한 워크로드로 가른다. 신원 조회는
/// 호출자가 준 함수로 한다 — 운영은 데몬 상태와 플랫폼을 쓰고, 시험은 재사용을
/// 모의한다.
fn observable_shell_roots(
    candidates: Vec<(WorkloadId, Option<u32>, bool)>,
    recorded: impl Fn(&WorkloadId) -> Option<ProcessIdentity>,
    live: impl Fn(u32) -> Option<ProcessIdentity>,
) -> (Vec<(WorkloadId, u32)>, Vec<WorkloadId>) {
    let mut observed = Vec::new();
    let mut unobservable = Vec::new();
    for (workload_id, shell_pid, root_exited) in candidates {
        let anchor = recorded(&workload_id);
        let now = shell_pid.and_then(&live);
        match shell_root_observable(root_exited, shell_pid, anchor.as_ref(), now.as_ref()) {
            Some(pid) => observed.push((workload_id, pid)),
            None => unobservable.push(workload_id),
        }
    }
    (observed, unobservable)
}

fn tick(
    state: &Arc<DaemonState>,
    watched: &mut HashMap<WorkloadId, Watched>,
    heavy: &mut HashMap<WorkloadId, crate::heavy_task::HeavyWatch>,
) {
    let mut shell_candidates = Vec::new();
    let mut managed = Vec::new();
    {
        let registry = state.workloads.lock().unwrap_or_else(|p| p.into_inner());
        for entry in registry.values() {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            if guard.state != WorkloadState::Running {
                continue;
            }
            if guard.mode == LaunchMode::Shell {
                shell_candidates.push((
                    guard.workload_id.clone(),
                    guard.shell_pid,
                    guard.root_exited,
                ));
            } else if let Some(agent) = &guard.agent {
                // 관리 실행은 명령 서명과 실제 목표 pid가 이미 확정된 경우만.
                // 하위 도구가 띄운 다른 CLI에 세션을 귀속하지 않는다.
                if !guard.root_exited
                    && agent.pid != 0
                    && matches!(agent.agent.as_str(), "kimi" | "mcode")
                {
                    managed.push((
                        guard.workload_id.clone(),
                        agent.pid,
                        Some(agent.agent.clone()),
                    ));
                }
            }
        }
    }
    // F1: 셸 루트는 스폰 시점 신원으로 재검증한다 — 맨 pid만으로 훑으면 재사용된
    // pid의 무고한 트리에 에이전트·무거운 작업이 귀속된다(01 §1). 검증은 락을
    // 놓은 뒤에 한다 — 플랫폼 호출을 락 안에서 하지 않는다.
    let (shells, unobservable) = observable_shell_roots(
        shell_candidates,
        |workload_id| state.shell_identity(workload_id),
        term_platform::identity::process_identity,
    );
    // 루트가 나갔거나 재사용된 셸의 배지는 더 이상 이 셸의 것이 아니다 — 예전에는
    // 죽은 루트를 빈 트리로 보고 내렸던 것과 같은 결과다.
    for workload_id in &unobservable {
        clear_agent_status(state, workload_id);
    }
    // 감시 집합에서 빠진 워크로드는 세션을 한 번 닫고 잊는다.
    let live: HashSet<&WorkloadId> = shells
        .iter()
        .map(|(id, _)| id)
        .chain(managed.iter().map(|(id, _, _)| id))
        .collect();
    let gone: Vec<WorkloadId> = watched
        .keys()
        .filter(|id| !live.contains(id))
        .cloned()
        .collect();
    for workload_id in gone {
        crate::model_watch::forget_input(&workload_id);
        let entry = watched.remove(&workload_id);
        if entry.is_some_and(|e| e.persisted.is_some()) {
            end_workload_sessions(state, &workload_id);
        }
    }
    if shells.is_empty() && managed.is_empty() {
        return;
    }

    let roots: Vec<u32> = shells
        .iter()
        .map(|(_, pid)| *pid)
        .chain(managed.iter().map(|(_, pid, _)| *pid))
        .collect();
    let trees: HashMap<u32, Vec<ProcessBrief>> = scan_process_trees(&roots);
    crate::heavy_task::observe(state, &shells, &trees, heavy);
    let now = state.now_ms();

    // Codex `/model`은 세션 기록보다 먼저 전역 config.toml에 저장된다 — 바뀌었으면
    // 마지막으로 입력받은 Codex pane에 귀속한다(model_watch 머리말 참고).
    let model_context = crate::model_watch::ModelContext::current(state);
    let codex_workloads: Vec<WorkloadId> = watched
        .iter()
        .filter(|(_, w)| w.agent == "codex")
        .map(|(id, _)| id.clone())
        .collect();
    if let Some(target) =
        crate::model_watch::codex_config_target(&model_context, now, &codex_workloads)
    {
        if let Some(watch) = watched.get_mut(&target) {
            watch.model.apply_codex_config_change(&model_context);
        }
    }

    let watchers = shells
        .into_iter()
        .map(|(id, root)| (id, root, None))
        .chain(managed);
    for (workload_id, root, known_agent) in watchers {
        let tree = trees.get(&root);
        let detected = known_agent.map(|agent| (agent, root)).or_else(|| {
            tree.and_then(|tree| detect_agent_in_tree(tree))
                .map(|(agent, pid)| (agent.to_string(), pid))
        });

        let Some((agent, pid)) = detected else {
            // 실행이 방금 찍은 대화는 감시가 그 CLI를 한 번 보기 전까지 내리지 않는다.
            if launch_stamp_pending(state, &workload_id, now) {
                continue;
            }
            // 에이전트가 사라졌다: 배지를 내리고 세션을 닫는다.
            if let Some(previous) = watched.remove(&workload_id) {
                if previous.persisted.is_some() {
                    end_workload_sessions(state, &workload_id);
                }
            }
            clear_agent_status(state, &workload_id);
            continue;
        };

        // (agent, pid)가 바뀌면 새 프로세스다 — 이전 세션을 닫고 처음부터.
        let fresh = watched
            .get(&workload_id)
            .is_none_or(|w| w.agent != agent || w.pid != pid);
        if fresh {
            if let Some(previous) = watched.remove(&workload_id) {
                if previous.persisted.is_some() {
                    end_workload_sessions(state, &workload_id);
                }
            }
            watched.insert(
                workload_id.clone(),
                Watched {
                    agent: agent.clone(),
                    pid,
                    resolved: None,
                    resolve_failures: 0,
                    live_status: None,
                    detected_at_ms: now,
                    ticks: 0,
                    persisted: None,
                    persisted_title: None,
                    model: crate::model_watch::ModelWatch::new(),
                },
            );
        }
        let Some(watch) = watched.get_mut(&workload_id) else {
            continue;
        };

        let Some(brief) = tree.and_then(|tree| tree.iter().find(|p| p.pid == pid)) else {
            continue;
        };
        let due = should_reresolve(&agent, watch.resolved.is_some(), watch.ticks);
        if agent != "mcode" && due {
            watch.update_session(agent_session::resolve(&agent, pid, brief), brief);
        }
        watch.ticks = watch.ticks.wrapping_add(1);
        crate::model_watch::refresh(
            &model_context,
            &agent,
            Some(brief),
            watch.resolved.as_ref(),
            &mut watch.model,
        );
        if agent == "mcode" {
            let session = watch.model.mcode_session();
            let prior = watch.resolved.as_ref().map(|r| &r.session_id);
            if due || session.map(|s| &s.session_id) != prior {
                let resolved = session.and_then(|s| agent_session::resolve_mcode(s, pid));
                watch.update_session(resolved, brief);
            }
        }

        let Some(entry) = state.workload_entry(&workload_id) else {
            continue;
        };
        let (broadcast, persist) = {
            let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            // 감시가 CLI를 봤다: 임시 식별은 여기서 끝난다(같은 에이전트면 아래에서 대화를 넘겨받는다).
            let stamp = guard.launch_stamp.take();
            let previous = guard.agent.as_ref();
            let mut status = AgentStatus {
                agent: agent.clone(),
                pid,
                detected_at_ms: watch.detected_at_ms,
                session_id: None,
                session_name: None,
                session_source: None,
                session_status: None,
                provider: None,
                model: None,
                effort: None,
                model_source: None,
                usage_limits: None,
            };
            match watch.session_for_badge(previous, due) {
                Some(resolved) => {
                    status.session_id = Some(resolved.session_id.clone());
                    status.session_name = resolved.name.clone();
                    status.session_source = Some(resolved.source);
                    status.session_status = resolved.status.clone();
                }
                // 관찰로 못 알아냈으면 이미 아는 값(hook/launch)을 지우지
                // 않는다 — 같은 프로세스인 한 그 값이 여전히 최선이다.
                // 반대로 **관찰로 얻은** 값은 들고 가지 않는다: 여기 올 때
                // `resolved`가 비어 있다는 것은 재확인이 연속 실패해 방금
                // 버렸다는 뜻이고(RESOLVE_FAILURE_LIMIT), 다시 실으면 버린
                // 의미가 없다.
                None => {
                    // 실행이 찍어 둔 대화는 감시가 처음 본 그 CLI에 넘겨준다(런처가 띄운 다른 pid여도).
                    let stamp = stamp
                        .as_ref()
                        .filter(|s| previous.is_none() && s.agent == agent);
                    if let Some(previous) = previous
                        .filter(|p| {
                            p.agent == agent && p.pid == pid && !observed_source(p.session_source)
                        })
                        .or(stamp)
                    {
                        status.session_id = previous.session_id.clone();
                        status.session_name = previous.session_name.clone();
                        status.session_source = previous.session_source;
                        status.session_status = previous.session_status.clone();
                    }
                }
            }
            // 대화가 아직 저장되지 않은 세션(복구 대상이 아니라 id는 싣지 않는다)도
            // 지금 상태는 싣는다. `/clear` 직후처럼 알던 세션이 남아 있어도 이쪽이
            // 지금 것이다.
            if let Some(live) = &watch.live_status {
                status.session_status = Some(live.clone());
            }
            // Codex는 상태를 알리지 않는다 — rollout의 차례 기록으로 정한 상태를 쓴다.
            // 자동 입력이 busy → idle을 응답 끝으로 세고, 작업 중에는 끼어들지 않는다.
            if status.session_status.is_none() {
                status.session_status = watch.model.codex_turn_status().map(str::to_string);
            }
            match watch.model.current() {
                Some((observation, source)) => {
                    status.model = observation.model.clone();
                    status.effort = observation.effort.clone();
                    status.model_source = Some(*source);
                }
                // 아직 못 알아냈으면 같은 프로세스가 이미 가진 값을 지우지 않는다.
                None => {
                    if let Some(previous) = previous.filter(|p| p.agent == agent && p.pid == pid) {
                        status.model = previous.model.clone();
                        status.effort = previous.effort.clone();
                        status.model_source = previous.model_source;
                    }
                }
            }
            status.provider = watch.model.provider().map(str::to_string);
            if agent == "kimi"
                && matches!(
                    status.provider.as_deref(),
                    Some("Kimi Code" | "Kimi Open Platform")
                )
            {
                if let Some(effort) = &guard.kimi_handoff_effort {
                    status.effort = Some(effort.clone());
                }
            }
            // 사용량 한도도 같은 규칙: 일시적 읽기 실패로 알던 배지를 지우지
            // 않는다. 진짜 해제는 캐시가 해제된 창으로 재기록되거나 프로세스가
            // 끝날 때 온다(clear_agent_status).
            status.usage_limits = match watch.model.usage_limits() {
                Some(limits) => Some(limits),
                None => previous
                    .filter(|p| {
                        p.agent == agent && p.pid == pid && p.session_id == status.session_id
                    })
                    .and_then(|p| p.usage_limits),
            };
            let broadcast = !previous.is_some_and(|p| agent_status_eq(p, &status));
            let persist = status.session_id.clone().map(|session_id| {
                (
                    session_id,
                    guard.cwd.clone(),
                    guard.session_id.clone(),
                    status.session_source,
                )
            });
            if broadcast {
                guard.agent = Some(status);
            }
            (broadcast, persist)
        };
        if broadcast {
            if let Some((_, _, session, _)) = &persist {
                if let Err(e) = crate::handoff_rules::observe(state, session) {
                    tracing::warn!(error = %e.message, "handoff checkpoint unavailable");
                }
            }
            state.workload_state_changed(&workload_id);
        }

        // 저장: 세션 id가 처음 잡혔거나 바뀌었을 때, 같은 세션의 제목이 새로 생겼을 때.
        let Some((session_id, cwd, pty_session_id, source)) = persist else {
            continue;
        };
        let key = (agent.clone(), session_id.clone());
        let resolved = watch
            .resolved
            .as_ref()
            .filter(|r| r.session_id == session_id);
        let title = resolved.and_then(|r| r.title.as_deref());
        if !needs_persist(
            watch.persisted.as_ref(),
            watch.persisted_title.as_deref(),
            &key,
            title,
        ) {
            continue;
        }
        // 다른 세션으로 바뀐 경우만 이전 기록을 닫는다(제목 갱신은 같은 기록이다).
        if let Some((prev_agent, prev_session)) = watch.persisted.as_ref().filter(|p| **p != key) {
            if let Err(error) = state.storage.end_agent_session(
                &workload_id,
                prev_agent,
                prev_session,
                END_REPLACED,
            ) {
                tracing::warn!(workload = %workload_id, %error, "agent session end failed");
            }
        }
        let program = agent_session::observed_program(brief, &agent);
        let ok = persist_upsert(
            state,
            AgentSessionUpsert {
                workload_id: workload_id.clone(),
                pty_session_id: Some(pty_session_id),
                agent: agent.clone(),
                agent_session_id: session_id.clone(),
                cwd: resolved.and_then(|r| r.cwd.clone()).unwrap_or(cwd),
                title: title.map(str::to_string),
                program,
                source: source.unwrap_or(AgentSessionSource::Registry),
            },
        );
        if ok {
            watch.persisted = Some(key);
            watch.persisted_title = title.map(str::to_string);
        }
    }
}

/// 배지를 내린다(에이전트가 사라졌을 때). 이미 없으면 아무것도 하지 않는다.
fn clear_agent_status(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    let Some(entry) = state.workload_entry(workload_id) else {
        return;
    };
    let cleared = {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        // 확인을 기다리던 임시 식별도 함께 내린다.
        let stamp = guard.launch_stamp.take();
        guard.agent.take().or(stamp).is_some()
    };
    if cleared {
        state.workload_state_changed(workload_id);
    }
}

fn end_workload_sessions(state: &Arc<DaemonState>, workload_id: &WorkloadId) {
    if let Err(error) = state
        .storage
        .end_agent_sessions_for_workload(workload_id, END_WORKLOAD_EXITED)
    {
        tracing::warn!(workload = %workload_id, %error, "agent session close failed");
    }
}

/// 저장 실패는 경고 한 줄이다 — 감시는 계속 돈다.
fn persist_upsert(state: &Arc<DaemonState>, upsert: AgentSessionUpsert) -> bool {
    let workload_id = upsert.workload_id.clone();
    match state.storage.upsert_agent_session(upsert) {
        Ok(_) => true,
        Err(error) => {
            tracing::warn!(workload = %workload_id, %error, "agent session upsert failed");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_that_arrives_after_the_first_save_is_saved_too() {
        let key = ("codex".to_string(), "thread-1".to_string());
        // 처음 잡힌 세션은 제목이 없어도 저장한다.
        assert!(needs_persist(None, None, &key, None));
        // 같은 세션에 몇 초 뒤 thread_name이 생기면 다시 저장한다.
        assert!(needs_persist(Some(&key), None, &key, Some("Fix login")));
        // 이름이 바뀌어도(Claude /rename) 다시 저장한다.
        assert!(needs_persist(Some(&key), Some("old"), &key, Some("new")));
        // 같은 제목이거나 잠깐 못 읽었으면 쓰지 않는다.
        assert!(!needs_persist(Some(&key), Some("same"), &key, Some("same")));
        assert!(!needs_persist(Some(&key), Some("same"), &key, None));
        assert!(!needs_persist(Some(&key), None, &key, None));
        // 다른 세션이면 제목과 상관없이 저장한다.
        let other = ("codex".to_string(), "thread-2".to_string());
        assert!(needs_persist(Some(&key), Some("t"), &other, Some("t")));
    }

    #[test]
    fn kimi_and_mcode_identify_explicit_resume_arguments_only() {
        for (agent, id) in [("kimi", "session_first"), ("mcode", "mvs_first")] {
            assert_eq!(
                session_id_from_argv(agent, &argv(&["--session", id])).as_deref(),
                Some(id)
            );
            assert_eq!(
                session_id_from_argv(agent, &argv(&[&format!("--session={id}")])).as_deref(),
                Some(id)
            );
            assert_eq!(session_id_from_argv(agent, &argv(&["--continue"])), None);
            assert_eq!(session_id_from_argv(agent, &argv(&["--session"])), None);
            assert_eq!(
                session_id_from_argv(agent, &argv(&["--session", "-x"])),
                None
            );
            assert_eq!(
                session_id_from_argv(agent, &argv(&["--", "--session", id])),
                None
            );
        }
        for flag in ["-S", "--resume", "-r"] {
            let args = argv(&[flag, "session_kimi"]);
            assert_eq!(
                session_id_from_argv("kimi", &args).as_deref(),
                Some("session_kimi")
            );
            assert_eq!(session_id_from_argv("mcode", &args), None);
        }
    }

    #[test]
    fn opencode_resume_flags_identify_the_exact_session() {
        for args in [
            vec!["--session", "ses_123abc"],
            vec!["-s", "ses_123abc"],
            vec!["--session=ses_123abc"],
        ] {
            let args: Vec<_> = args.into_iter().map(str::to_string).collect();
            assert_eq!(
                session_id_from_argv("opencode", &args).as_deref(),
                Some("ses_123abc")
            );
            assert_eq!(session_id_from_argv("codex", &args), None);
        }
        for args in [
            vec!["--session", "--auto"],
            vec!["--continue"],
            vec!["--session-id", "ses_123abc"],
            vec!["--session", "ses_123abc", "--fork"],
            vec!["--", "--session", "ses_123abc"],
        ] {
            let args: Vec<_> = args.into_iter().map(str::to_string).collect();
            assert_eq!(session_id_from_argv("opencode", &args), None);
        }
    }

    fn brief(pid: u32, ppid: u32, exe: Option<&str>, cmd: &[&str]) -> ProcessBrief {
        ProcessBrief {
            pid,
            ppid,
            name: exe
                .and_then(|e| e.rsplit_once('/').map(|(_, n)| n))
                .unwrap_or_default()
                .to_string(),
            exe: exe.map(str::to_string),
            cmd: cmd.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn direct_binary_match_via_exe_and_argv0() {
        let tree = vec![
            brief(1, 0, Some("/bin/zsh"), &["-zsh"]),
            brief(2, 1, Some("/Users/x/.local/bin/claude"), &["claude"]),
        ];
        assert_eq!(detect_agent_in_tree(&tree), Some(("claude", 2)));

        let tree = vec![
            brief(1, 0, Some("/bin/zsh"), &["-zsh"]),
            // exe를 못 얻은 경우 argv[0] 이름으로도 잡는다.
            brief(3, 1, None, &["codex"]),
        ];
        assert_eq!(detect_agent_in_tree(&tree), Some(("codex", 3)));

        let tree = vec![brief(4, 1, Some("/Users/x/.local/bin/kimi"), &["kimi"])];
        assert_eq!(detect_agent_in_tree(&tree), Some(("kimi", 4)));

        let tree = vec![brief(
            5,
            1,
            Some("/Users/x/.kimi-code/bin/kimi-code"),
            &["kimi-code"],
        )];
        assert_eq!(detect_agent_in_tree(&tree), Some(("kimi", 5)));

        let tree = vec![brief(6, 1, None, &["kimi-code"])];
        assert_eq!(detect_agent_in_tree(&tree), Some(("kimi", 6)));
    }

    #[test]
    fn npm_package_marker_matches_any_arg() {
        let tree = vec![
            brief(1, 0, Some("/bin/zsh"), &["-zsh"]),
            brief(
                2,
                1,
                Some("/usr/local/bin/node"),
                &[
                    "node",
                    "/Users/x/lib/node_modules/@anthropic-ai/claude-code/cli.js",
                ],
            ),
        ];
        assert_eq!(detect_agent_in_tree(&tree), Some(("claude", 2)));

        let windows_style = brief(
            2,
            1,
            Some("C:\\node.exe"),
            &[
                "C:\\node.exe",
                "C:\\x\\node_modules\\@openai\\codex\\bin\\codex.js",
            ],
        );
        assert_eq!(detect_agent_in_tree(&[windows_style]), Some(("codex", 2)));
    }

    #[test]
    fn mcode_is_detected_by_process_title_and_entry_point() {
        // 실행된 mcode는 프로세스 제목을 "minimax-code"로 바꿔 argv[0]만 남긴다(exe는 node).
        let tree = vec![
            brief(1, 0, Some("/bin/zsh"), &["-zsh"]),
            brief(2, 1, Some("/Users/x/.nvm/bin/node"), &["minimax-code", ""]),
        ];
        assert_eq!(detect_agent_in_tree(&tree), Some(("mcode", 2)));

        // 제목을 바꾸기 전(시작 직후)에는 cli.js 경로로 잡는다.
        let tree = vec![brief(
            2,
            1,
            Some("/usr/local/bin/node"),
            &[
                "node",
                "/Users/x/.minimax-code/releases/0.8.8/lib/node_modules/@minimax-ai/code/cli.js",
            ],
        )];
        assert_eq!(detect_agent_in_tree(&tree), Some(("mcode", 2)));

        // 관리 실행은 실행 파일 이름으로.
        assert_eq!(
            detect_agent_in_command("/Users/x/.minimax-code/bin/mcode", &[]),
            Some("mcode")
        );

        // 같은 패키지의 mcode-tools는 AI CLI가 아니다.
        let tools = brief(
            3,
            1,
            Some("/usr/local/bin/node"),
            &[
                "node",
                "/usr/local/lib/node_modules/@minimax-ai/code/mcode-tools.js",
            ],
        );
        assert_eq!(detect_agent_in_tree(&[tools]), None);
    }

    #[test]
    fn handoff_output_cannot_override_the_running_cli() {
        let prompt = "Continue the task.\nPreviously edited @anthropic-ai/claude-code/cli.js";
        assert_eq!(
            detect_agent_in_command("/bin/codex", &argv(&[prompt])),
            Some("codex")
        );
        let npm = argv(&["/lib/@openai/codex/bin/codex.js", prompt]);
        assert_eq!(detect_agent_in_command("/bin/node", &npm), Some("codex"));
        assert_eq!(detect_agent_in_command("/bin/echo", &argv(&[prompt])), None);
    }

    #[test]
    fn file_like_arguments_do_not_false_positive() {
        // vim claude.md / cat opencode-notes.txt 같은 인자는 잡지 않는다.
        let tree = vec![
            brief(1, 0, Some("/bin/zsh"), &["-zsh"]),
            brief(2, 1, Some("/usr/bin/vim"), &["vim", "claude.md"]),
            brief(3, 1, Some("/usr/bin/cat"), &["cat", "notes/opencode.md"]),
        ];
        assert_eq!(detect_agent_in_tree(&tree), None);
    }

    #[test]
    fn shallowest_match_wins() {
        // 셸 바로 아래 claude, 그 아래(깊이 2) codex가 있으면 claude가 주인.
        let tree = vec![
            brief(1, 0, Some("/bin/zsh"), &["-zsh"]),
            brief(2, 1, Some("/bin/claude"), &["claude"]),
            brief(3, 2, Some("/bin/codex"), &["codex"]),
        ];
        assert_eq!(detect_agent_in_tree(&tree), Some(("claude", 2)));
    }

    fn argv(args: &[&str]) -> Vec<String> {
        args.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn launch_arguments_pin_a_session_id_when_one_is_given() {
        const ID: &str = "7db2598e-c360-48fe-a2d5-0240993c9f7a";
        assert_eq!(
            session_id_from_argv("claude", &argv(&["--resume", ID])),
            Some(ID.to_string())
        );
        assert_eq!(
            session_id_from_argv("claude", &argv(&["-r", ID])),
            Some(ID.to_string())
        );
        assert_eq!(
            session_id_from_argv("claude", &argv(&["--session-id", ID, "--verbose"])),
            Some(ID.to_string())
        );
        assert_eq!(
            session_id_from_argv("claude", &argv(&[&format!("--session-id={ID}")])),
            Some(ID.to_string())
        );
        assert_eq!(
            session_id_from_argv("codex", &argv(&["resume", ID])),
            Some(ID.to_string())
        );
    }

    #[test]
    fn launch_arguments_without_a_real_id_pin_nothing() {
        const ID: &str = "7db2598e-c360-48fe-a2d5-0240993c9f7a";
        // 값이 아니라 다음 플래그다.
        assert_eq!(
            session_id_from_argv("codex", &argv(&["resume", "--last"])),
            None
        );
        // 값이 아예 없다.
        assert_eq!(session_id_from_argv("claude", &argv(&["--resume"])), None);
        // 경로 문자가 든 값은 세션 id가 아니다.
        assert_eq!(
            session_id_from_argv("claude", &argv(&["--resume", "../../etc/passwd"])),
            None
        );
        // 에이전트마다 받는 플래그가 다르다.
        assert_eq!(
            session_id_from_argv("codex", &argv(&["--resume", ID])),
            None
        );
        assert_eq!(session_id_from_argv("claude", &argv(&["resume", ID])), None);
        // 평범한 실행에는 아무것도 없다.
        assert_eq!(session_id_from_argv("claude", &argv(&["--continue"])), None);
        assert_eq!(session_id_from_argv("claude", &[]), None);
        // 플래그처럼 보이는 값은 계약 규칙(첫 글자 영숫자)에서 걸린다 —
        // 통과하면 `codex resume <id>`에 그대로 끼워져 플래그가 된다.
        for planted in [
            "--dangerously-bypass-approvals-and-sandbox",
            "-r",
            ".",
            "..",
        ] {
            assert_eq!(
                session_id_from_argv("codex", &argv(&["resume", planted])),
                None,
                "{planted:?}"
            );
            assert_eq!(
                session_id_from_argv("claude", &argv(&[&format!("--session-id={planted}")])),
                None,
                "{planted:?}"
            );
        }
    }

    /// 재확인이 연속으로 실패하면 알던 세션을 버린다 — 그러지 않으면 대화가
    /// 끝난 뒤에도 예전 id가 계속 브로드캐스트·저장된다.
    #[test]
    fn resolve_failures_drop_the_cached_session_after_the_limit() {
        let mut failures = 0;
        for attempt in 1..RESOLVE_FAILURE_LIMIT {
            assert!(
                !note_resolve_failure(&mut failures),
                "{attempt}번째 실패로는 버리지 않는다"
            );
            assert_eq!(failures, attempt);
        }
        assert!(note_resolve_failure(&mut failures), "상한에 닿으면 버린다");
        // 카운터는 되돌아간다 — 다음 주기를 처음부터 센다.
        assert_eq!(failures, 0);
        // 성공 한 번이 끼면 카운터는 호출자가 0으로 되돌린다(tick 참고).
        assert!(!note_resolve_failure(&mut failures));
    }

    /// 버린 뒤에 "이미 아는 값"으로 되살아나지 않게, 관찰 출처와 hook/launch
    /// 출처를 구분한다.
    #[test]
    fn only_observed_sources_are_dropped_on_resolve_failure() {
        assert!(observed_source(Some(AgentSessionSource::Registry)));
        assert!(observed_source(Some(AgentSessionSource::LockFile)));
        assert!(!observed_source(Some(AgentSessionSource::Hook)));
        assert!(!observed_source(Some(AgentSessionSource::Launch)));
        assert!(!observed_source(None));
    }

    #[test]
    fn reresolve_cadence_is_eager_until_known_then_agent_specific() {
        // 아직 모르면 언제나 다시 본다.
        for ticks in 0..5 {
            assert!(should_reresolve("claude", false, ticks));
            assert!(should_reresolve("codex", false, ticks));
        }
        // claude는 매 틱(레지스트리 한 번 읽기 — 상태/이름이 살아 있어야 한다).
        for ticks in 0..5 {
            assert!(should_reresolve("claude", true, ticks));
        }
        // codex는 3틱마다(fd 열거는 비싸다).
        assert!(should_reresolve("codex", true, 0));
        assert!(!should_reresolve("codex", true, 1));
        assert!(!should_reresolve("codex", true, 2));
        assert!(should_reresolve("codex", true, 3));
    }

    #[test]
    fn broadcast_comparison_ignores_only_the_detection_timestamp() {
        let base = AgentStatus {
            agent: "claude".into(),
            pid: 7,
            detected_at_ms: 1_000,
            session_id: Some("abc".into()),
            session_name: Some("name".into()),
            session_source: Some(AgentSessionSource::Registry),
            session_status: Some("idle".into()),
            provider: None,
            model: Some("Opus 5 (1M context)".into()),
            effort: Some("xhigh".into()),
            model_source: Some(term_contracts::snapshot::AgentModelSource::StatusLine),
            usage_limits: None,
        };
        let mut later = base.clone();
        later.detected_at_ms = 99_000;
        assert!(agent_status_eq(&base, &later), "감지 시각은 비교에서 뺀다");

        for mutate in [
            (|s: &mut AgentStatus| s.pid = 8) as fn(&mut AgentStatus),
            |s| s.agent = "codex".into(),
            |s| s.session_id = Some("other".into()),
            |s| s.session_name = None,
            |s| s.session_source = Some(AgentSessionSource::Hook),
            |s| s.session_status = Some("busy".into()),
            |s| s.model = Some("Sonnet 5".into()),
            |s| s.effort = None,
            |s| s.model_source = Some(term_contracts::snapshot::AgentModelSource::Transcript),
        ] {
            let mut changed = base.clone();
            mutate(&mut changed);
            assert!(!agent_status_eq(&base, &changed), "{changed:?}");
        }
    }

    #[test]
    fn command_matching_covers_bare_name_and_path() {
        assert_eq!(detect_agent_in_command("/bin/gemini", &[]), Some("gemini"));
        assert_eq!(
            detect_agent_in_command("node", &["/tools/@google/gemini-cli/dist/index.js".into()]),
            Some("gemini")
        );
        assert_eq!(
            detect_agent_in_command("claude", &["--continue".into()]),
            Some("claude")
        );
        assert_eq!(
            detect_agent_in_command("/opt/homebrew/bin/opencode", &["run".into()]),
            Some("opencode")
        );
        assert_eq!(
            detect_agent_in_command("python3", &["script.py".into()]),
            None
        );
        // Windows 네이티브 설치본: 역슬래시 경로 + `.exe`(대소문자 무관).
        assert_eq!(
            detect_agent_in_command(r"C:\Users\x\.local\bin\claude.exe", &[]),
            Some("claude")
        );
        assert_eq!(
            detect_agent_in_command(r"C:\npm\claude.exe", &["--continue".into()]),
            Some("claude")
        );
        assert_eq!(
            detect_agent_in_command(r"C:\Program Files\Claude\CLAUDE.EXE", &[]),
            Some("claude")
        );
        assert_eq!(detect_agent_in_command("claude.exe", &[]), Some("claude"));
        // `.exe`만 벗긴다 — 다른 확장자는 여전히 다른 이름이다.
        assert_eq!(detect_agent_in_command("/x/claude.md", &[]), None);
        assert_eq!(detect_agent_in_command(r"C:\x\claude.cmd", &[]), None);
        assert_eq!(detect_agent_in_command(".exe", &[]), None);
    }

    #[test]
    fn windows_native_binary_is_detected_in_the_tree() {
        let tree = vec![
            brief(1, 0, Some(r"C:\Windows\System32\cmd.exe"), &["cmd.exe"]),
            brief(
                2,
                1,
                Some(r"C:\Users\x\.local\bin\claude.exe"),
                &[r"C:\Users\x\.local\bin\claude.exe", "--continue"],
            ),
        ];
        assert_eq!(detect_agent_in_tree(&tree), Some(("claude", 2)));
        // exe를 못 얻어도 argv[0]의 `.exe` 이름으로 잡는다.
        let tree = vec![brief(3, 1, None, &["codex.exe", "resume"])];
        assert_eq!(detect_agent_in_tree(&tree), Some(("codex", 3)));
    }

    fn identity(pid: u32, start_token: &str, boot_id: &str) -> ProcessIdentity {
        ProcessIdentity {
            pid,
            start_token: start_token.to_string(),
            boot_id: boot_id.to_string(),
        }
    }

    #[test]
    fn a_reused_shell_root_pid_is_not_observed() {
        let recorded = identity(4242, "1000", "boot-a");
        // 같은 pid, 다른 시작 토큰 — 루트가 나가고 pid가 재사용된 상황.
        let reused = identity(4242, "2000", "boot-a");
        assert_eq!(
            shell_root_observable(false, Some(4242), Some(&recorded), Some(&reused)),
            None
        );
        // 재부팅 뒤에는 boot id가 달라진다.
        let rebooted = identity(4242, "1000", "boot-b");
        assert_eq!(
            shell_root_observable(false, Some(4242), Some(&recorded), Some(&rebooted)),
            None
        );
        // 같은 프로세스면 관측한다.
        assert_eq!(
            shell_root_observable(false, Some(4242), Some(&recorded), Some(&recorded)),
            Some(4242)
        );
    }

    #[test]
    fn a_shell_root_that_cannot_be_verified_is_not_observed() {
        let recorded = identity(7, "1", "boot");
        // 루트가 이미 나간 셸 — 자손이 남아 있어도 그 pid는 더 이상 이 셸의 것이 아니다.
        assert_eq!(
            shell_root_observable(true, Some(7), Some(&recorded), Some(&recorded)),
            None
        );
        // 기록된 신원이 없다 — 관측·완화의 닻이 없는 셸이다.
        assert_eq!(
            shell_root_observable(false, Some(7), None, Some(&recorded)),
            None
        );
        // 프로세스가 없거나 조회할 수 없다(None은 "일치"가 아니라 "검증 불가").
        assert_eq!(
            shell_root_observable(false, Some(7), Some(&recorded), None),
            None
        );
        // 셸 pid가 아직 없다.
        assert_eq!(
            shell_root_observable(false, None, Some(&recorded), Some(&recorded)),
            None
        );
        // 기록된 신원과 다른 pid를 보고 있다.
        assert_eq!(
            shell_root_observable(false, Some(8), Some(&recorded), Some(&recorded)),
            None
        );
    }

    #[test]
    fn observable_shell_roots_keeps_only_verified_roots() {
        let ours = WorkloadId::generate();
        let reused = WorkloadId::generate();
        let exited = WorkloadId::generate();
        let unanchored = WorkloadId::generate();
        let (observed, unobservable) = observable_shell_roots(
            vec![
                (ours.clone(), Some(11), false),
                (reused.clone(), Some(12), false),
                (exited.clone(), Some(13), true),
                (unanchored.clone(), Some(14), false),
            ],
            |id| {
                if *id == ours {
                    Some(identity(11, "11", "boot"))
                } else if *id == reused {
                    Some(identity(12, "12", "boot"))
                } else if *id == exited {
                    Some(identity(13, "13", "boot"))
                } else {
                    None
                }
            },
            |pid| match pid {
                11 => Some(identity(11, "11", "boot")),
                // pid 12에는 이제 다른 프로세스가 있다(재사용).
                12 => Some(identity(12, "99", "boot")),
                13 => Some(identity(13, "13", "boot")),
                _ => None,
            },
        );
        assert_eq!(observed, vec![(ours, 11)]);
        assert_eq!(unobservable, vec![reused, exited, unanchored]);
    }

    #[test]
    fn a_live_process_with_a_foreign_start_token_is_not_ours() {
        // 실제 신원 읽기로 확인한다: 살아 있는 자식의 pid에 다른 시작 토큰을
        // 기록해 두면(재사용 모의) 관측하지 않는다.
        let mut child = if cfg!(windows) {
            std::process::Command::new("ping")
                .args(["-n", "30", "127.0.0.1"])
                .spawn()
                .expect("spawn ping")
        } else {
            std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .expect("spawn sleep")
        };
        let pid = child.id();
        let live = term_platform::identity::process_identity(pid).expect("child identity");
        assert_eq!(
            shell_root_observable(false, Some(pid), Some(&live), Some(&live)),
            Some(pid)
        );
        let foreign = ProcessIdentity {
            start_token: format!("{}-other", live.start_token),
            ..live.clone()
        };
        assert_eq!(
            shell_root_observable(false, Some(pid), Some(&foreign), Some(&live)),
            None
        );
        let _ = child.kill();
        let _ = child.wait();
    }
}
