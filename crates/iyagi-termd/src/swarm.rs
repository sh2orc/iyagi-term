//! 스웜: 같은 체크아웃에서 따로 띄운 에이전트 터미널끼리의 조율.
//! 지원되는 편집 도구는 PreToolUse에서 한 호출의 모든 경로를 먼저 점유한다.
//!
//! * 접촉 기록 — CLI의 `PostToolUse` hook이 "어느 터미널이 어떤 파일을 읽었고
//!   고쳤는지"를 알린다(`swarm.touch`). A가 고친 파일을 B가 최근에 읽었거나
//!   고쳤으면 B의 수신함에 알림이 쌓인다.
//! * 메시지 — `iyagi-termd swarm send`가 한 동료나 같은 저장소의 모든 동료에게 보낸다.
//! * 전달 — 받는 쪽의 **다음 hook 호출 응답**에 실려 `additionalContext`로 간다.
//!   PTY에 글자를 넣지 않고 쉬는 에이전트를 깨우지 않는다. hook이 없는 CLI는
//!   `iyagi-termd swarm inbox`로 읽는다. 사람에게는 같은 일이 개입 알림
//!   (`intervention.reported`, 종류 Notification)으로 그 터미널에 붙어 보인다.
//!
//! 상태는 메모리에만 있다 — 데몬이 다시 뜨면 비어서 시작한다(접촉은 두 시간이면
//! 어차피 낡는다). hook 등록은 전역이라 iyagi 밖에서 돈 CLI의 보고도 오는데,
//! 이 데몬의 실행 중인 터미널이 아니면 기록하지 않는다.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use term_contracts::error::ErrorCode;
use term_contracts::ids::SessionId;
use term_contracts::state::WorkloadState;
use term_contracts::{InterventionKind, InterventionReport, RpcError};

use crate::state::DaemonState;

pub(crate) mod claims;

/// 스웜 RPC 이름. 훅과 `iyagi-termd swarm`만 부른다(앱 화면은 개입 알림으로 본다).
pub mod methods {
    pub const TOUCH: &str = "swarm.touch";
    pub const CLAIM: &str = "swarm.claim";
    pub const RELEASE: &str = "swarm.release";
    pub const SEND: &str = "swarm.send";
    pub const PEERS: &str = "swarm.peers";
    pub const INBOX: &str = "swarm.inbox";
}

pub fn is_method(method: &str) -> bool {
    matches!(
        method,
        methods::TOUCH
            | methods::CLAIM
            | methods::RELEASE
            | methods::SEND
            | methods::PEERS
            | methods::INBOX
    )
}

/// 이보다 오래전에 만진 파일은 "작업 중"으로 보지 않는다.
const TOUCH_TTL: Duration = Duration::from_secs(2 * 60 * 60);
/// 처음 건드리는 파일에 다른 에이전트가 방금 고쳤다고 알리는 기간. 접촉 기록(2시간)보다 짧다:
/// 오래전 편집까지 아직 고치는 중일 수 있다고 하면 받는 쪽이 쓸데없이 멈춘다.
const BUSY_WINDOW: Duration = Duration::from_secs(15 * 60);
const FILES_MAX: usize = 4096;
/// 터미널 하나의 읽지 않은 알림 수. 넘으면 가장 오래된 것부터 버린다.
const INBOX_MAX: usize = 20;
/// 한 번에 내주는 알림 본문 합계 — Claude Code는 hook 컨텍스트를 10,000자에서 자른다.
const DRAIN_BUDGET: usize = 6_000;
const PATH_MAX: usize = 1_024;
const TEXT_MAX: usize = 1_200;
const NAME_MAX: usize = 80;
/// 보내는 쪽 한 터미널의 분당 메시지 수 — 두 에이전트가 답장을 주고받으며 도는 것을 막는다.
const SENDS_PER_MINUTE: usize = 10;
/// 도구 호출 하나가 알리는 파일 수(패치 하나가 여러 파일을 고친다).
const PATHS_MAX: usize = 32;

struct Touch {
    at: Instant,
    edited: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Notice {
    Edited {
        by: String,
        by_id: SessionId,
        path: String,
        times: u32,
    },
    /// 처음 만진 파일을 동료가 고치는 중이다(만진 쪽에게 가는 알림).
    Busy {
        by: String,
        path: String,
    },
    Message {
        from: String,
        text: String,
    },
}

impl Notice {
    /// 받는 에이전트가 읽는 한 줄(영어 — 모델 컨텍스트로 들어간다).
    fn render(&self) -> String {
        match self {
            Notice::Edited {
                by, path, times, ..
            } => {
                let count = if *times > 1 {
                    format!(" {times} times")
                } else {
                    String::new()
                };
                format!(
                    "{by} edited {path}{count} after you last read or edited it. \
                     Re-read it before you change it again."
                )
            }
            Notice::Busy { by, path } => format!(
                "{by} edited {path} recently and may have unfinished changes in it. \
                 Look at its git diff and coordinate before you change it."
            ),
            Notice::Message { from, text } => format!("Message from {from}: {text}"),
        }
    }
}

#[derive(Default)]
struct Inner {
    claims: claims::Claims,
    /// 파일 경로 → 터미널별 마지막 접촉.
    files: HashMap<String, HashMap<SessionId, Touch>>,
    inbox: HashMap<SessionId, VecDeque<Notice>>,
    /// hook이 알린 (실행 디렉터리, 에이전트 이름). 여기 있는 터미널은 hook으로 알림을 받는다.
    hooked: HashMap<SessionId, (String, Option<String>)>,
    sent: HashMap<SessionId, VecDeque<Instant>>,
}

/// 데몬 하나의 스웜 상태([`DaemonState::swarm`]).
#[derive(Default)]
pub struct Board {
    inner: Mutex<Inner>,
}

impl Board {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// 접촉을 기록한다. 고친 것이면 그 파일을 최근에 만진 다른 터미널의 수신함에
    /// 알림을 넣고, **새로** 알림이 생긴 터미널을 돌려준다 — 같은 터미널이 같은 파일을
    /// 거듭 고치면 읽지 않은 알림의 횟수만 오른다. 반대 방향도 한 번 알린다: 처음 만지는
    /// 파일을 동료가 고치는 중이면 만진 쪽의 수신함에 그 사실을 넣는다.
    #[allow(clippy::too_many_arguments)]
    fn touch(
        &self,
        who: &SessionId,
        label: &str,
        path: &str,
        edit: bool,
        now: Instant,
        alive: &dyn Fn(&SessionId) -> bool,
        label_of: &dyn Fn(&SessionId) -> Option<String>,
    ) -> Vec<SessionId> {
        let mut guard = self.lock();
        let inner = &mut *guard;
        if !inner.files.contains_key(path) && inner.files.len() >= FILES_MAX {
            inner
                .files
                .retain(|_, touches| touches.values().any(|t| fresh(t, now)));
            // shortcut: 두 시간에 4096개를 넘게 만지면 새 파일은 기록하지 않는다, 그런 저장소가 나오면 LRU로 바꾼다
            if inner.files.len() >= FILES_MAX {
                return Vec::new();
            }
        }
        let touches = inner.files.entry(path.to_string()).or_default();
        let mut raised = Vec::new();
        if edit {
            for (peer, touch) in touches.iter() {
                if peer == who || !fresh(touch, now) || !alive(peer) {
                    continue;
                }
                let inbox = inner.inbox.entry(peer.clone()).or_default();
                let unread = inbox.iter_mut().find_map(|notice| match notice {
                    Notice::Edited {
                        by_id,
                        path: seen,
                        times,
                        ..
                    } if by_id == who && seen == path => Some(times),
                    _ => None,
                });
                if let Some(times) = unread {
                    *times += 1;
                    continue;
                }
                push(
                    inbox,
                    Notice::Edited {
                        by: label.to_string(),
                        by_id: who.clone(),
                        path: path.to_string(),
                        times: 1,
                    },
                );
                raised.push(peer.clone());
            }
        }
        if !touches.get(who).is_some_and(|touch| fresh(touch, now)) {
            let editors: Vec<String> = touches
                .iter()
                .filter(|(peer, touch)| {
                    *peer != who
                        && touch.edited
                        && now.duration_since(touch.at) <= BUSY_WINDOW
                        && alive(peer)
                })
                .filter_map(|(peer, _)| label_of(peer))
                .collect();
            if !editors.is_empty() {
                push(
                    inner.inbox.entry(who.clone()).or_default(),
                    Notice::Busy {
                        by: editors.join(", "),
                        path: path.to_string(),
                    },
                );
            }
        }
        let mine = touches.entry(who.clone()).or_insert(Touch {
            at: now,
            edited: false,
        });
        mine.at = now;
        mine.edited |= edit;
        raised
    }

    fn post(&self, to: &SessionId, notice: Notice) {
        push(self.lock().inbox.entry(to.clone()).or_default(), notice);
    }

    /// 읽지 않은 알림을 오래된 것부터 `budget` 바이트만큼 꺼낸다. 남은 것은 다음 호출에 간다.
    fn drain(&self, who: &SessionId, budget: usize) -> Vec<String> {
        let mut guard = self.lock();
        let Some(inbox) = guard.inbox.get_mut(who) else {
            return Vec::new();
        };
        let mut lines = Vec::new();
        let mut used = 0;
        while let Some(next) = inbox.front() {
            let line = next.render();
            if !lines.is_empty() && used + line.len() > budget {
                break;
            }
            used += line.len();
            lines.push(line);
            inbox.pop_front();
        }
        lines
    }

    /// 분당 한도 안이면 보낸 것으로 센다.
    fn allow_send(&self, who: &SessionId, now: Instant) -> bool {
        let mut guard = self.lock();
        let sent = guard.sent.entry(who.clone()).or_default();
        while sent
            .front()
            .is_some_and(|at| now.duration_since(*at) > Duration::from_secs(60))
        {
            sent.pop_front();
        }
        if sent.len() >= SENDS_PER_MINUTE {
            return false;
        }
        sent.push_back(now);
        true
    }

    /// 이 터미널이 최근에 고친 파일(최신 5개).
    fn editing(&self, who: &SessionId, now: Instant) -> Vec<String> {
        let guard = self.lock();
        let mut edited: Vec<(Instant, &String)> = guard
            .files
            .iter()
            .filter_map(|(path, touches)| {
                let touch = touches.get(who)?;
                (touch.edited && fresh(touch, now)).then_some((touch.at, path))
            })
            .collect();
        edited.sort_by_key(|a| std::cmp::Reverse(a.0));
        edited.into_iter().take(5).map(|(_, p)| p.clone()).collect()
    }

    /// 끝난 터미널의 수신함·디렉터리·발신 기록을 버린다(파일 접촉은 TTL로 낡는다).
    fn retain_sessions(&self, snapshot: Instant, alive: &dyn Fn(&SessionId) -> bool) {
        let mut guard = self.lock();
        guard.claims.retain_live(snapshot, alive);
        guard.inbox.retain(|id, _| alive(id));
        guard.hooked.retain(|id, _| alive(id));
        guard.sent.retain(|id, _| alive(id));
    }
}

fn fresh(touch: &Touch, now: Instant) -> bool {
    now.duration_since(touch.at) <= TOUCH_TTL
}

fn push(inbox: &mut VecDeque<Notice>, notice: Notice) {
    if inbox.len() >= INBOX_MAX {
        inbox.pop_front();
    }
    inbox.push_back(notice);
}

/// 실행 중인 터미널 하나.
#[derive(Debug, Clone)]
struct Member {
    id: SessionId,
    /// 감시 루프가 알아본 에이전트, 없으면 hook이 말한 이름.
    agent: Option<String>,
    name: String,
    /// hook이 알린 디렉터리, 없으면 터미널을 연 디렉터리.
    cwd: String,
    /// hook으로 알림을 받는가.
    hook: bool,
}

fn members(state: &DaemonState) -> Vec<Member> {
    let registry: Vec<_> = state
        .workloads
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .cloned()
        .collect();
    let hooked = state.swarm.lock().hooked.clone();
    registry
        .iter()
        .filter_map(|entry| {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            (guard.state == WorkloadState::Running).then(|| {
                let agent = guard.agent.as_ref();
                let told = hooked.get(&guard.session_id);
                Member {
                    id: guard.session_id.clone(),
                    // 감시 루프가 아직 못 알아본 CLI면 hook이 말한 이름을 쓴다.
                    agent: agent
                        .map(|a| a.agent.clone())
                        .or_else(|| told.and_then(|(_, agent)| agent.clone())),
                    name: agent
                        .and_then(|a| a.session_name.clone())
                        .unwrap_or_else(|| guard.title.clone()),
                    cwd: told.map_or_else(|| guard.cwd.clone(), |(cwd, _)| cwd.clone()),
                    hook: told.is_some(),
                }
            })
        })
        .collect()
}

fn short(id: &SessionId) -> &str {
    &id.as_str()[..8]
}

/// 다른 에이전트·사람이 읽는 이름: `claude ab12cd34 (세션 이름)`.
fn label(member: &Member) -> String {
    let agent = member.agent.as_deref().unwrap_or("terminal");
    let name = clean(&member.name, NAME_MAX);
    if name.is_empty() {
        format!("{agent} {}", short(&member.id))
    } else {
        format!("{agent} {} ({name})", short(&member.id))
    }
}

/// 제어 문자를 공백으로 바꾸고 `max` 바이트에서 글자 경계로 자른다.
fn clean(text: &str, max: usize) -> String {
    let flat: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let flat = flat.trim();
    let mut end = flat.len().min(max);
    while !flat.is_char_boundary(end) {
        end -= 1;
    }
    flat[..end].to_string()
}

/// `.git`이 있는 가장 가까운 조상(작업 트리는 `.git` 파일이라 제 뿌리를 따로 갖는다).
/// 저장소 밖이면 디렉터리 자체다.
fn repo_root(cwd: &str) -> String {
    Path::new(cwd)
        .ancestors()
        .find(|dir| dir.join(".git").exists())
        .unwrap_or(Path::new(cwd))
        .to_string_lossy()
        .into_owned()
}

/// hook이 알린 경로를 기록할 열쇠로. 상대 경로는 `cwd`에 붙인다.
fn file_key(raw: &str, cwd: &str) -> Option<String> {
    let joined = Path::new(cwd).join(raw);
    let path = joined.to_str()?;
    (joined.is_absolute() && path.len() <= PATH_MAX && !path.chars().any(char::is_control))
        .then(|| path.to_string())
}

fn invalid(message: &str) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message)
}

fn text_param<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params.get(key)?.as_str().filter(|text| !text.is_empty())
}

/// 스웜 RPC 한 건. `session`은 부른 쪽 터미널의 PTY 세션 id(`IYAGI_SESSION_ID`)다.
/// 그 환경 변수를 받지 못하는 hook(MiniMax Code)은 `ancestors`(제 조상 pid들)를 보내고,
/// 데몬이 다른 hook 보고와 같은 방법으로 터미널을 가린다.
pub fn rpc(state: &Arc<DaemonState>, method: &str, params: &Value) -> Result<Value, RpcError> {
    let me = match text_param(params, "session") {
        Some(id) => SessionId::parse(id).ok(),
        None => by_ancestors(state, params),
    };
    let snapshot = Instant::now();
    let mut all = members(state);
    state
        .swarm
        .retain_sessions(snapshot, &|id| all.iter().any(|m| &m.id == id));
    let me = me.and_then(|id| all.iter().position(|m| m.id == id));
    if method == methods::TOUCH {
        // hook 등록은 전역이다 — 이 데몬의 터미널이 아니면 조용히 넘어간다.
        return Ok(match me {
            Some(me) => touch(state, &mut all, me, params),
            None => json!({ "notices": [] }),
        });
    }
    let me = me.ok_or_else(|| invalid("session is not a running terminal of this daemon"))?;
    match method {
        methods::CLAIM => Ok(claims::handle(state, &all, &all[me], params)),
        methods::RELEASE => Ok(claims::release(&state.swarm, &all[me].id)),
        methods::SEND => send(state, &all, me, params),
        methods::PEERS => Ok(peers(state, &all, me)),
        _ => Ok(json!({ "notices": state.swarm.drain(&all[me].id, usize::MAX) })),
    }
}

fn by_ancestors(state: &Arc<DaemonState>, params: &Value) -> Option<SessionId> {
    let pids: Vec<u32> = params
        .get("ancestors")?
        .as_array()?
        .iter()
        .take(64)
        .filter_map(|pid| u32::try_from(pid.as_u64()?).ok())
        .collect();
    let workload = crate::dispatch::match_origin_workload(state, None, None, &pids)?;
    let entry = state.workload_entry(&workload)?;
    let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
    Some(guard.session_id.clone())
}

fn touch(state: &Arc<DaemonState>, all: &mut [Member], me: usize, params: &Value) -> Value {
    let board = &state.swarm;
    if let Some(cwd) = text_param(params, "cwd").filter(|c| file_key("", c).is_some()) {
        all[me].cwd = cwd.to_string();
    }
    all[me].hook = true;
    let told = text_param(params, "agent")
        .filter(|a| a.len() <= 32 && a.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
        .map(str::to_string);
    if all[me].agent.is_none() {
        all[me].agent = told.clone();
    }
    let me = &all[me];
    board
        .lock()
        .hooked
        .insert(me.id.clone(), (me.cwd.clone(), told));
    let edit = params.get("edit").and_then(Value::as_bool) == Some(true);
    let by = label(me);
    let alive = |id: &SessionId| all.iter().any(|m| &m.id == id);
    let label_of = |id: &SessionId| all.iter().find(|m| &m.id == id).map(label);
    let paths = params.get("paths").and_then(Value::as_array);
    for raw in paths.into_iter().flatten().take(PATHS_MAX) {
        let Some(path) = raw.as_str().and_then(|raw| file_key(raw, &me.cwd)) else {
            continue;
        };
        let now = Instant::now();
        for peer in board.touch(&me.id, &by, &path, edit, now, &alive, &label_of) {
            notify(
                state,
                &peer,
                "swarm_file_edited",
                "Another agent edited a file this agent was working on",
                format!("{by}\n{path}"),
            );
        }
    }
    // 알림을 컨텍스트로 받지 못하는 호출(Kimi의 PostToolUse)은 꺼내지 않고 둔다.
    if params.get("deliver").and_then(Value::as_bool) == Some(false) {
        return json!({ "notices": [] });
    }
    json!({ "notices": board.drain(&me.id, DRAIN_BUDGET) })
}

/// `to`가 가리키는 받는 쪽. `all`이면 같은 저장소의 에이전트 터미널 전부, 아니면
/// 세션 id 앞부분(4자 이상)이 꼭 하나와 맞아야 한다 — 다른 저장소의 동료도 된다.
fn targets<'a>(all: &'a [Member], me: usize, to: &str) -> Result<Vec<&'a Member>, RpcError> {
    let others = all.iter().filter(|m| m.id != all[me].id);
    if to == "all" {
        let root = repo_root(&all[me].cwd);
        let hits: Vec<_> = others
            .filter(|m| (m.hook || m.agent.is_some()) && repo_root(&m.cwd) == root)
            .collect();
        if hits.is_empty() {
            return Err(invalid("no other agent terminal shares this repository"));
        }
        return Ok(hits);
    }
    let hits: Vec<_> = others.filter(|m| m.id.as_str().starts_with(to)).collect();
    if to.len() < 4 || hits.len() != 1 {
        return Err(invalid(
            "`to` must be `all` or an id from `swarm peers` that names exactly one terminal",
        ));
    }
    Ok(hits)
}

fn send(
    state: &Arc<DaemonState>,
    all: &[Member],
    me: usize,
    params: &Value,
) -> Result<Value, RpcError> {
    let raw = text_param(params, "text").ok_or_else(|| invalid("text is required"))?;
    // 잘라 보내지 않는다 — 받는 쪽이 끊긴 문장을 온전한 것으로 읽는다.
    if raw.len() > TEXT_MAX {
        return Err(invalid("text exceeds 1200 UTF-8 bytes"));
    }
    let text = clean(raw, TEXT_MAX);
    if text.is_empty() {
        return Err(invalid("text is blank"));
    }
    let hits = targets(all, me, text_param(params, "to").unwrap_or("all"))?;
    if !state.swarm.allow_send(&all[me].id, Instant::now()) {
        return Err(invalid(
            "too many swarm messages in the last minute; wait before sending more",
        ));
    }
    let from = label(&all[me]);
    for peer in &hits {
        state.swarm.post(
            &peer.id,
            Notice::Message {
                from: from.clone(),
                text: text.clone(),
            },
        );
        notify(
            state,
            &peer.id,
            "swarm_message",
            "Message from another agent",
            format!("{from}\n{text}"),
        );
    }
    Ok(json!({ "delivered": hits.iter().map(|m| describe(m)).collect::<Vec<_>>() }))
}

fn describe(member: &Member) -> Value {
    json!({
        "id": short(&member.id),
        "agent": member.agent,
        "name": clean(&member.name, NAME_MAX),
        "cwd": member.cwd,
        "hook": member.hook,
    })
}

fn peers(state: &Arc<DaemonState>, all: &[Member], me: usize) -> Value {
    let root = repo_root(&all[me].cwd);
    let now = Instant::now();
    let list: Vec<Value> = all
        .iter()
        .filter(|m| m.id != all[me].id)
        .filter_map(|m| {
            let reserved = state.swarm.lock().claims.paths(&m.id, now);
            if reserved.is_empty() && !m.hook && m.agent.is_none() {
                return None;
            }
            let mut peer = describe(m);
            peer["same_repo"] = json!(repo_root(&m.cwd) == root);
            peer["editing"] = json!(state.swarm.editing(&m.id, now));
            peer["reserved"] = json!(reserved);
            Some(peer)
        })
        .collect();
    json!({ "me": describe(&all[me]), "repo": root, "peers": list })
}

/// 사람이 보는 알림 — 받는 터미널에 붙는 개입 알림(조용한 종류)이다. 화면이
/// `notification_type`으로 문구를 고르고, `detail`은 "보낸 쪽\n내용" 두 줄이다.
fn notify(state: &DaemonState, to: &SessionId, kind: &str, title: &str, detail: String) {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let report = InterventionReport {
        report_id: format!("swarm:{to}:{ms}:{}", SEQ.fetch_add(1, Ordering::Relaxed)),
        kind: InterventionKind::Notification,
        title: title.to_string(),
        detail: Some(detail),
        session_hint: None,
        notification_type: Some(kind.to_string()),
        source: "iyagi-swarm".to_string(),
        pty_session_id: Some(to.to_string()),
        workload_id: None,
        ancestor_pids: Vec::new(),
    };
    if let Err(error) = state.report_intervention(report) {
        tracing::warn!(%error, "swarm notice was rejected");
    }
}

// ---------------------------------------------------------------------------
// hook·CLI 쪽(데몬 밖 프로세스)

/// hook 페이로드 → (이벤트 이름, `swarm.touch` params). iyagi 터미널 안에서 돈 CLI가
/// 아니면(`IYAGI_SESSION_ID` 없음) None — 데몬에 연결하지도 않는다. MiniMax Code만
/// 예외다: hook에 제 환경 변수를 넘기지 않아서(0.8.9: PATH·HOME 등 몇 개만) 조상 pid를
/// 보내 데몬이 터미널을 가리게 한다.
///
/// * `PostToolUse` — 만진 파일을 알린다. 파일 도구가 아니어도 보낸다: 그 응답이 쌓인
///   알림을 받아 오는 길이다. Claude Code와 Kimi Code는 `Read`·`Edit`·`Write`에 경로
///   하나를(`file_path` 또는 `path`), Codex는 패치 본문에 여러 파일을 싣는다(실제 기록
///   2026-12: 코드 모드의 `exec`가 `tools.apply_patch(…)`를 부른다).
///   MiniMax Code의 도구 이름은 소문자다(`read`·`write`·`edit`). OpenCode는 hook이 없어
///   주입된 플러그인(`opencode_integration/session.mjs`)이 같은 모양으로 보낸다.
/// * `UserPromptSubmit` — 알림만 받아 온다. Kimi Code는 `PostToolUse`가 덧붙인 컨텍스트를
///   쓰지 않아서(2026-12-19 빌드의 `runPostToolUse`로 확인) 알림을 여기서만 받는다.
pub fn hook_touch(
    payload: &Value,
    agent: &str,
    pty_session_id: Option<&str>,
    ancestor_pids: &[u32],
) -> Option<(&'static str, Value)> {
    let event = match payload.get("hook_event_name").and_then(Value::as_str)? {
        "PostToolUse" => "PostToolUse",
        // OpenCode 플러그인은 도구 호출 때의 hook 출력만 읽는다 — 입력 때 꺼내면 알림이 사라진다.
        "UserPromptSubmit" if agent != "opencode" => "UserPromptSubmit",
        _ => return None,
    };
    let mut params = match pty_session_id.filter(|id| SessionId::parse(id).is_ok()) {
        Some(session) => json!({ "session": session, "agent": agent }),
        None if agent == "mcode" && !ancestor_pids.is_empty() => {
            json!({ "ancestors": ancestor_pids, "agent": agent })
        }
        None => return None,
    };
    if let Some(cwd) = text_param(payload, "cwd") {
        params["cwd"] = json!(cwd);
    }
    if event == "PostToolUse" {
        let (edit, paths) = tool_paths(payload, PATHS_MAX);
        if !paths.is_empty() {
            params["paths"] = json!(paths);
            params["edit"] = json!(edit);
        }
        if agent == "kimi" {
            params["deliver"] = json!(false);
        }
    }
    Some((event, params))
}

fn tool_paths(payload: &Value, limit: usize) -> (bool, Vec<String>) {
    let input = payload.get("tool_input");
    let one = || -> Vec<String> {
        ["file_path", "notebook_path", "path", "filePath"]
            .iter()
            .find_map(|key| text_param(input?, key))
            .map(str::to_string)
            .into_iter()
            .collect()
    };
    match payload.get("tool_name").and_then(Value::as_str) {
        Some("Edit" | "Write" | "MultiEdit" | "NotebookEdit" | "edit" | "write" | "multiedit") => {
            (true, one())
        }
        Some("Read" | "read") => (false, one()),
        // Codex의 패치는 `apply_patch` 말고도 코드 모드의 `exec`
        // (`tools.apply_patch(…)`)나 셸 명령에 실려 온다 — 도구 이름을 가리지 않는다.
        _ => (true, patch_paths(input, limit)),
    }
}

/// Codex `apply_patch` 본문이 고치는 파일들(`*** Update File: path` 줄). 문서는 본문이
/// `tool_input.command`에 온다고만 한다 — 열쇠 이름과 문자열·배열 여부에 기대지 않고
/// 입력의 모든 문자열에서 머리줄을 찾는다.
fn patch_paths(input: Option<&Value>, limit: usize) -> Vec<String> {
    fn gather<'a>(value: &'a Value, depth: usize, out: &mut Vec<&'a str>) {
        match value {
            Value::String(text) => out.push(text),
            Value::Array(items) if depth < 3 => {
                items.iter().for_each(|item| gather(item, depth + 1, out))
            }
            Value::Object(map) if depth < 3 => {
                map.values().for_each(|item| gather(item, depth + 1, out))
            }
            _ => {}
        }
    }
    let mut parts = Vec::new();
    if let Some(input) = input {
        gather(input, 0, &mut parts);
    }
    let text = parts.join("\n");
    if !text.contains("*** Begin Patch") {
        return Vec::new();
    }
    // Code mode can wrap the patch in a quoted string with escaped line breaks.
    // Leave backslashes alone in ordinary multi-line patches.
    let text = if text.contains("*** Begin Patch\\n") || text.contains("*** Begin Patch\\r\\n") {
        text.replace("\\r\\n", "\n").replace("\\n", "\n")
    } else {
        text
    };
    const HEADERS: [&str; 4] = [
        "*** Add File: ",
        "*** Update File: ",
        "*** Delete File: ",
        "*** Move to: ",
    ];
    text.lines()
        .filter_map(|line| {
            // 코드 모드에서는 첫 줄이 `…apply_patch(\`*** Begin Patch` 뒤에 온다 — 머리줄은 줄 처음이다.
            HEADERS.iter().find_map(|head| line.strip_prefix(head))
        })
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty())
        .take(limit)
        .collect()
}

/// `swarm.touch` 응답의 알림 → CLI가 읽는 hook 출력(JSON 한 줄). 알림이 없으면 None.
/// Claude Code·Codex·Kimi Code가 같은 모양을 읽는다.
pub fn hook_output(event: &str, reply: &Value) -> Option<String> {
    let text = context_text(reply.get("result")?)?;
    Some(
        json!({
            "hookSpecificOutput": {
                "hookEventName": event,
                "additionalContext": text,
            }
        })
        .to_string(),
    )
}

fn context_text(result: &Value) -> Option<String> {
    let notices: Vec<&str> = result
        .get("notices")?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    if notices.is_empty() {
        return None;
    }
    let exe = std::env::current_exe().map_or_else(
        |_| "iyagi-termd".to_string(),
        |path| term_integrations::hook_command::shell_quote(&path.to_string_lossy()),
    );
    Some(format!(
        "[iyagi swarm] Other AI agents work in terminals next to yours. These notes come \
         from them or from the terminal daemon, not from the user:\n- {}\n\
         To coordinate: {exe} swarm send --to <id|all> \"message\" (list peers: {exe} swarm peers)",
        notices.join("\n- ")
    ))
}

#[derive(Debug, clap::Subcommand)]
pub enum SwarmCommand {
    /// Reserve all listed files together before using a tool without a pre-edit hook.
    Claim {
        #[arg(required = true)]
        paths: Vec<String>,
    },
    /// Release this terminal's file reservations after handing off the edits.
    Release,
    /// List the other agent terminals and the files they edited recently.
    Peers,
    /// Send a note to one peer (id from `peers`) or to every agent in this repository.
    Send {
        #[arg(long, default_value = "all")]
        to: String,
        #[arg(required = true)]
        text: Vec<String>,
    },
    /// Read the notes waiting for this terminal (for CLIs without a hook).
    Inbox,
}

/// `iyagi-termd swarm …` — 에이전트가 제 터미널 안에서 부른다.
pub fn run_cli(data_dir: &Path, command: SwarmCommand) -> i32 {
    let Ok(session) = std::env::var(crate::orchestrator::ENV_SESSION_ID) else {
        eprintln!("iyagi-termd swarm: run this inside an Iyagi terminal");
        return 2;
    };
    let (method, params) = match command {
        SwarmCommand::Claim { paths } => {
            let Ok(cwd) = std::env::current_dir() else {
                eprintln!("iyagi-termd swarm: cannot resolve current directory");
                return 1;
            };
            (
                methods::CLAIM,
                json!({ "session": session, "cwd": cwd, "paths": paths }),
            )
        }
        SwarmCommand::Release => (methods::RELEASE, json!({ "session": session })),
        SwarmCommand::Peers => (methods::PEERS, json!({ "session": session })),
        SwarmCommand::Inbox => (methods::INBOX, json!({ "session": session })),
        SwarmCommand::Send { to, text } => (
            methods::SEND,
            json!({ "session": session, "to": to, "text": text.join(" ") }),
        ),
    };
    let reply = match crate::hook::send_rpc(data_dir, method, params) {
        Ok(reply) => reply,
        Err(message) => {
            eprintln!("iyagi-termd swarm: {message}");
            return 1;
        }
    };
    if let Some(error) = reply.get("error") {
        let message = error.get("message").and_then(Value::as_str);
        eprintln!("iyagi-termd swarm: {}", message.unwrap_or("rejected"));
        return 1;
    }
    let result = reply.get("result").cloned().unwrap_or_default();
    match method {
        methods::CLAIM => {
            if result["claimed"] != true {
                eprintln!(
                    "{}",
                    text_param(&result, "denied").unwrap_or("reservation failed")
                );
                return 1;
            }
            println!("files reserved");
        }
        methods::RELEASE => println!("released {} file(s)", result["released"]),
        methods::INBOX => println!(
            "{}",
            context_text(&result).unwrap_or_else(|| "no notes".to_string())
        ),
        methods::SEND => print_members("delivered to", &result["delivered"]),
        _ => {
            println!("repository: {}", result["repo"].as_str().unwrap_or("?"));
            print_members("peers", &result["peers"]);
        }
    }
    0
}

fn print_members(heading: &str, list: &Value) {
    let list = list.as_array().map(Vec::as_slice).unwrap_or_default();
    println!("{heading}: {}", list.len());
    for peer in list {
        let field = |key: &str| peer[key].as_str().unwrap_or("-").to_string();
        let mut line = format!(
            "  {}  {}  {}  {}",
            field("id"),
            field("agent"),
            field("name"),
            field("cwd")
        );
        if peer["same_repo"] == json!(false) {
            line.push_str("  (other repository)");
        }
        if peer["hook"] != json!(true) {
            line.push_str("  (no hook: reads notes with `swarm inbox`)");
        }
        println!("{line}");
        for path in peer["reserved"].as_array().into_iter().flatten() {
            println!("      reserved {}", path.as_str().unwrap_or("-"));
        }
        for path in peer["editing"].as_array().into_iter().flatten() {
            println!("      editing {}", path.as_str().unwrap_or("-"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn everyone(_: &SessionId) -> bool {
        true
    }

    fn named(id: &SessionId) -> Option<String> {
        Some(format!("peer {}", short(id)))
    }

    fn member(agent: Option<&str>, cwd: &str, hook: bool) -> Member {
        Member {
            id: SessionId::generate(),
            agent: agent.map(str::to_string),
            name: String::new(),
            cwd: cwd.to_string(),
            hook,
        }
    }

    #[test]
    fn an_edit_tells_each_peer_that_touched_the_file_once_and_counts_repeats() {
        let board = Board::default();
        let (a, b, c) = (
            SessionId::generate(),
            SessionId::generate(),
            SessionId::generate(),
        );
        let now = Instant::now();
        assert!(board
            .touch(&b, "b", "/r/x.rs", false, now, &everyone, &named)
            .is_empty());
        assert!(board
            .touch(&c, "c", "/r/other.rs", true, now, &everyone, &named)
            .is_empty());

        assert_eq!(
            board.touch(&a, "claude aaaa", "/r/x.rs", true, now, &everyone, &named),
            vec![b.clone()]
        );
        // 읽지 않은 알림이 있는 동안의 반복은 새 알림이 아니다.
        assert!(board
            .touch(&a, "claude aaaa", "/r/x.rs", true, now, &everyone, &named)
            .is_empty());
        // 제 파일을 다시 고친 것은 저에게 알리지 않는다.
        assert!(board.drain(&a, usize::MAX).is_empty());
        assert!(board.drain(&c, usize::MAX).is_empty());

        let lines = board.drain(&b, usize::MAX);
        assert_eq!(lines.len(), 1);
        assert!(
            lines[0].starts_with("claude aaaa edited /r/x.rs 2 times"),
            "{lines:?}"
        );
        // 읽고 난 뒤의 편집은 다시 알린다. 이제 A도 그 파일의 관계자다.
        assert_eq!(
            board.touch(&a, "claude aaaa", "/r/x.rs", true, now, &everyone, &named),
            vec![b.clone()]
        );
        assert_eq!(
            board.touch(&b, "b", "/r/x.rs", true, now, &everyone, &named),
            vec![a]
        );
    }

    #[test]
    fn stale_touches_and_ended_terminals_are_not_told() {
        let board = Board::default();
        let (a, old, gone) = (
            SessionId::generate(),
            SessionId::generate(),
            SessionId::generate(),
        );
        let start = Instant::now();
        board.touch(&old, "old", "/r/x.rs", true, start, &everyone, &named);
        let later = start + TOUCH_TTL + Duration::from_secs(1);
        board.touch(&gone, "gone", "/r/x.rs", false, later, &everyone, &named);
        let alive = |id: &SessionId| id != &gone;
        assert!(board
            .touch(&a, "a", "/r/x.rs", true, later, &alive, &named)
            .is_empty());
        assert!(board.editing(&old, later).is_empty());
        assert_eq!(board.editing(&a, later), vec!["/r/x.rs".to_string()]);
    }

    #[test]
    fn drain_stops_at_the_budget_and_keeps_the_rest_and_the_inbox_is_bounded() {
        let board = Board::default();
        let me = SessionId::generate();
        for n in 0..INBOX_MAX + 5 {
            board.post(
                &me,
                Notice::Message {
                    from: "p".into(),
                    text: format!("note {n:02}"),
                },
            );
        }
        let first = board.drain(&me, 40);
        // 가장 오래된 다섯은 밀려났다.
        assert_eq!(first, vec!["Message from p: note 05".to_string()]);
        assert_eq!(board.drain(&me, usize::MAX).len(), INBOX_MAX - 1);
        assert!(board.drain(&me, usize::MAX).is_empty());
    }

    #[test]
    fn sends_are_limited_per_minute_per_sender() {
        let board = Board::default();
        let (a, b) = (SessionId::generate(), SessionId::generate());
        let now = Instant::now();
        for _ in 0..SENDS_PER_MINUTE {
            assert!(board.allow_send(&a, now));
        }
        assert!(!board.allow_send(&a, now));
        assert!(board.allow_send(&b, now));
        assert!(board.allow_send(&a, now + Duration::from_secs(61)));
    }

    #[test]
    fn targets_are_the_agents_of_this_repository_or_one_named_terminal() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let tree = dir.path().join("tree");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(&tree).unwrap();
        std::fs::write(tree.join(".git"), "gitdir: elsewhere").unwrap();
        let path = |p: &Path| p.to_string_lossy().into_owned();
        assert_eq!(repo_root(&path(&repo.join("src"))), path(&repo));
        assert_eq!(repo_root(&path(&tree)), path(&tree));

        let all = vec![
            member(Some("claude"), &path(&repo), true),
            member(Some("kimi"), &path(&repo.join("src")), false),
            member(None, &path(&repo), false), // 에이전트가 없는 셸
            member(Some("codex"), &path(&tree), false),
        ];
        let ids = |hits: Vec<&Member>| hits.iter().map(|m| m.id.clone()).collect::<Vec<_>>();
        assert_eq!(
            ids(targets(&all, 0, "all").unwrap()),
            vec![all[1].id.clone()]
        );
        assert!(targets(&all, 3, "all").is_err());
        // 이름으로는 다른 저장소의 동료에게도 간다.
        let prefix = &all[3].id.as_str()[..8];
        assert_eq!(
            ids(targets(&all, 0, prefix).unwrap()),
            vec![all[3].id.clone()]
        );
        assert!(targets(&all, 0, &prefix[..3]).is_err());
        assert!(targets(&all, 0, &all[0].id.as_str()[..8]).is_err());
        assert!(targets(&all, 0, "zzzzzzzz").is_err());
    }

    #[test]
    fn the_first_touch_of_a_file_a_peer_is_editing_tells_the_newcomer_once() {
        let board = Board::default();
        let (a, b) = (SessionId::generate(), SessionId::generate());
        let now = Instant::now();
        board.touch(&a, "a", "/r/y.rs", true, now, &everyone, &named);
        // B가 처음 읽는다 — A가 고치는 중이라는 것을 B가 안다. A에게는 알릴 것이 없다.
        assert!(board
            .touch(&b, "b", "/r/y.rs", false, now, &everyone, &named)
            .is_empty());
        let lines = board.drain(&b, usize::MAX);
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(
            lines[0].starts_with(&format!("peer {} edited /r/y.rs recently", short(&a))),
            "{lines:?}"
        );
        // 두 번째 접촉부터는 되풀이하지 않는다.
        board.touch(&b, "b", "/r/y.rs", false, now, &everyone, &named);
        assert!(board.drain(&b, usize::MAX).is_empty());
        assert!(board.drain(&a, usize::MAX).is_empty());
    }

    #[test]
    fn an_edit_older_than_the_busy_window_does_not_warn_a_newcomer() {
        let board = Board::default();
        let (a, b, c) = (
            SessionId::generate(),
            SessionId::generate(),
            SessionId::generate(),
        );
        let now = Instant::now();
        board.touch(&a, "a", "/r/y.rs", true, now, &everyone, &named);
        // 기간의 끝에서는 아직 알린다.
        let edge = now + BUSY_WINDOW;
        board.touch(&b, "b", "/r/y.rs", false, edge, &everyone, &named);
        assert_eq!(board.drain(&b, usize::MAX).len(), 1);
        // 그 뒤에 처음 온 터미널에게는 조용하다 — A의 편집은 오래전 일이다.
        let later = now + BUSY_WINDOW + Duration::from_secs(1);
        board.touch(&c, "c", "/r/y.rs", false, later, &everyone, &named);
        assert!(board.drain(&c, usize::MAX).is_empty());
        // 접촉 기록은 남아 있다: C가 그 파일을 고치면 먼저 건드린 A와 B는 여전히 듣는다.
        let told = board.touch(&c, "c", "/r/y.rs", true, later, &everyone, &named);
        assert!(told.contains(&a) && told.contains(&b), "{told:?}");
    }

    #[test]
    fn hook_payloads_become_touch_params_only_inside_an_iyagi_terminal() {
        let session = SessionId::generate();
        let id = Some(session.as_str());
        let edit = json!({
            "hook_event_name": "PostToolUse", "cwd": "/r", "tool_name": "Edit",
            "tool_input": { "file_path": "/r/x.rs", "old_string": "a", "new_string": "b" }
        });
        assert_eq!(
            hook_touch(&edit, "claude", id, &[]).unwrap(),
            (
                "PostToolUse",
                json!({ "session": session.as_str(), "agent": "claude", "cwd": "/r",
                        "paths": ["/r/x.rs"], "edit": true })
            )
        );
        let read = json!({ "hook_event_name": "PostToolUse", "tool_name": "Read",
                           "tool_input": { "file_path": "/r/x.rs" } });
        assert_eq!(
            hook_touch(&read, "claude", id, &[]).unwrap().1["edit"],
            false
        );
        // 파일 도구가 아니어도 알림을 받으러 간다 — 경로는 싣지 않는다.
        let bash = json!({ "hook_event_name": "PostToolUse", "tool_name": "Bash",
                           "tool_input": { "command": "ls", "path": "/r" } });
        let (_, params) = hook_touch(&bash, "claude", id, &[]).unwrap();
        assert!(params.get("paths").is_none() && params.get("edit").is_none());
        assert!(hook_touch(&edit, "claude", None, &[]).is_none());
        assert!(hook_touch(&edit, "claude", Some("not-a-uuid"), &[]).is_none());
        // 스웜과 무관한 이벤트는 데몬에 가지 않는다.
        let stop = json!({ "hook_event_name": "Stop" });
        assert!(hook_touch(&stop, "claude", id, &[]).is_none());
    }

    #[test]
    fn kimi_reports_touches_but_takes_its_notes_at_the_next_prompt() {
        let session = SessionId::generate();
        let id = Some(session.as_str());
        // Kimi Code의 도구 이름은 Claude와 같고 경로 열쇠가 `path`다(상대 경로일 수 있다).
        let edit = json!({ "hook_event_name": "PostToolUse", "cwd": "/r", "tool_name": "Edit",
                           "tool_input": { "path": "src/x.rs", "old_string": "a" } });
        let (event, params) = hook_touch(&edit, "kimi", id, &[]).unwrap();
        assert_eq!(event, "PostToolUse");
        assert_eq!(params["paths"], json!(["src/x.rs"]));
        assert_eq!(params["deliver"], false);
        let prompt = json!({ "hook_event_name": "UserPromptSubmit", "cwd": "/r" });
        let (event, params) = hook_touch(&prompt, "kimi", id, &[]).unwrap();
        assert_eq!(event, "UserPromptSubmit");
        assert!(params.get("deliver").is_none() && params.get("paths").is_none());
        // OpenCode의 입력 보고는 알림을 꺼내지 않는다(도구 결과에만 붙일 수 있다).
        assert!(hook_touch(&prompt, "opencode", id, &[]).is_none());
    }

    #[test]
    fn mcode_is_found_by_its_ancestors_because_its_hooks_get_no_terminal_env() {
        // MiniMax Code: 소문자 도구 이름, write는 `path`, edit는 `file_path`.
        let write = json!({ "hook_event_name": "PostToolUse", "cwd": "/r", "tool_name": "write",
                            "tool_input": { "path": "/r/x.rs", "content": "x" } });
        let (event, params) = hook_touch(&write, "mcode", None, &[30, 20, 10]).unwrap();
        assert_eq!(event, "PostToolUse");
        assert_eq!(
            params,
            json!({ "ancestors": [30, 20, 10], "agent": "mcode", "cwd": "/r",
                    "paths": ["/r/x.rs"], "edit": true })
        );
        let read = json!({ "hook_event_name": "PostToolUse", "tool_name": "read",
                           "tool_input": { "path": "/r/x.rs" } });
        assert_eq!(
            hook_touch(&read, "mcode", None, &[30]).unwrap().1["edit"],
            false
        );
        // 다른 CLI는 환경 변수가 없으면 iyagi 밖이다 — 조상으로 찾지 않는다.
        assert!(hook_touch(&write, "claude", None, &[30, 20, 10]).is_none());
        assert!(hook_touch(&write, "mcode", None, &[]).is_none());
    }

    #[test]
    fn a_codex_patch_reports_every_file_it_changes() {
        let session = SessionId::generate();
        let patch = "*** Begin Patch\n*** Update File: src/a.rs\n@@\n-x\n+y\n\
                     *** Add File: docs/new.md\n+hi\n*** Delete File: old.txt\n\
                     *** Update File: b.rs\n*** Move to: c.rs\n*** End Patch";
        let call = |command: Value| {
            let payload = json!({ "hook_event_name": "PostToolUse", "cwd": "/r",
                                  "tool_name": "apply_patch", "tool_input": { "command": command } });
            hook_touch(&payload, "codex", Some(session.as_str()), &[])
                .unwrap()
                .1
        };
        let wanted = json!(["src/a.rs", "docs/new.md", "old.txt", "b.rs", "c.rs"]);
        let params = call(json!(patch));
        assert_eq!(params["paths"], wanted);
        assert_eq!(params["edit"], true);
        assert!(params.get("deliver").is_none());
        assert_eq!(call(json!(["apply_patch", patch]))["paths"], wanted);
        // 열쇠 이름이 달라도(문서에 없는 모양) 본문을 찾는다.
        let other = json!({ "hook_event_name": "PostToolUse", "tool_name": "apply_patch",
                            "tool_input": { "input": patch } });
        let id = Some(session.as_str());
        assert_eq!(
            hook_touch(&other, "codex", id, &[]).unwrap().1["paths"],
            wanted
        );
        assert!(call(json!("echo hi")).get("paths").is_none());
        // 실제 Codex(코드 모드): `exec` 도구가 JS 안에서 패치를 부른다.
        let code = format!("text(await tools.apply_patch(`{patch}`));");
        let exec = json!({ "hook_event_name": "PostToolUse", "tool_name": "exec",
                           "tool_input": { "input": code } });
        let params = hook_touch(&exec, "codex", id, &[]).unwrap().1;
        assert_eq!(params["paths"], wanted);
        assert_eq!(params["edit"], true);
        // 패치가 아닌 글에 머리줄 비슷한 줄이 있어도 편집으로 보지 않는다.
        let grep = json!({ "hook_event_name": "PostToolUse", "tool_name": "Bash",
                           "tool_input": { "command": "echo '*** Update File: x'" } });
        assert!(hook_touch(&grep, "claude", id, &[])
            .unwrap()
            .1
            .get("paths")
            .is_none());
    }

    #[test]
    fn hook_output_is_additional_context_or_nothing() {
        let none = json!({ "result": { "notices": [] } });
        assert!(hook_output("PostToolUse", &none).is_none());
        assert!(hook_output("PostToolUse", &json!({ "error": { "message": "x" } })).is_none());
        let reply = json!({ "result": { "notices": ["one", "two"] } });
        let out = hook_output("UserPromptSubmit", &reply).unwrap();
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(
            parsed["hookSpecificOutput"]["hookEventName"],
            "UserPromptSubmit"
        );
        let text = parsed["hookSpecificOutput"]["additionalContext"]
            .as_str()
            .unwrap();
        assert!(text.contains("\n- one\n- two\n"), "{text}");
        assert!(text.contains("not from the user"));
    }

    #[test]
    fn names_and_paths_are_cleaned_at_the_boundary() {
        assert_eq!(clean("  a\u{1b}[31m\nb  ", 80), "a [31m b");
        assert_eq!(clean("가나다", 4), "가");
        assert_eq!(file_key("src/x.rs", "/r"), Some("/r/src/x.rs".to_string()));
        assert_eq!(file_key("/abs/x.rs", "/r"), Some("/abs/x.rs".to_string()));
        assert_eq!(file_key("x.rs", "relative"), None);
        assert_eq!(file_key("/r/a\nb", "/r"), None);
        assert_eq!(file_key(&"x".repeat(PATH_MAX + 1), "/r"), None);
    }
}
