//! 에이전트 **현재 모델·effort** 추적기 — `agent_watch` 틱(1초)마다 부른다.
//! 파서와 즉시성 실측표는 [`crate::agent_model`]에 있다.
//!
//! * Claude Code: 상태줄 캐시(`iyagi-termd claude-usage`가 세션 id별로 기록)와
//!   transcript 꼬리를 **수정 시각·크기가 바뀔 때만** 다시 읽는다. 둘 다
//!   `/model`·`/effort` 직후 수십 ms 안에 갱신되므로 반영 지연은 틱 하나다.
//!   로그(Claude transcript·Codex rollout)는 자랐으면 지난번에 읽은 끝 뒤의
//!   완전한 줄만 다시 읽는다(`agent_model::TailFollower`) — 꼬리 256 KiB를
//!   틱마다 통째로 다시 읽으면 응답 하나가 3 ms다.
//! * Codex: 세션 기록(rollout)은 다음 턴에야 남는다. `/model` 선택은
//!   `config.toml`에 즉시 저장되므로, 그 파일 내용이 바뀌면 **마지막으로
//!   입력받은 Codex pane**(Codex pane이 하나뿐이면 그 pane)에 귀속한다. 다음 턴의
//!   rollout 기록이 더 새로우면 그 기록이 이긴다. 같은 꼬리에서 차례 기록
//!   (`task_started`·`task_complete`)도 읽어 Codex의 작업 상태로 쓴다
//!   ([`ModelWatch::codex_turn_status`]).
//! * mcode: 세션이 남긴 **마지막 LLM 호출 인자**(`llm-call.json`)를 읽는다
//!   ([`crate::mcode_model`]) — pane이 좁아 화면 상태줄이 effort를 그리지 못할
//!   때의 폴백이다. 세션 위치는 프로세스가 열어 둔 세션 로그에서 알아낸다.
//! * 세션 기록이 아직 없으면 실행 인수·(pane 시작 시점의) 설정 기본값을
//!   잠정값(`Defaults`)으로 쓴다.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use term_contracts::ids::WorkloadId;
use term_contracts::snapshot::{AgentModelSource, AgentUsageLimits};
use term_platform::proc_scan::ProcessBrief;

use crate::agent_model::{self, ClaudeModelEvent, CodexTurn, LaunchModel, ModelObservation};
use crate::agent_session::{self, Resolved};
use crate::state::DaemonState;

/// 마지막 입력으로부터 이 시간 안의 Codex pane만 전역 설정 변경의 주인으로 본다.
const CODEX_CONFIG_ATTRIBUTION_WINDOW_MS: u64 = 120_000;
/// 입력 기록 보존 기간 — 기록이 많아지면 이보다 오래된 항목을 정리한다.
const INPUT_RECORD_TTL_MS: u64 = 10 * 60_000;
const INPUT_LOG_PRUNE_AT: usize = 256;
/// `config.toml` 읽기 상한.
const CODEX_CONFIG_READ_MAX: u64 = 1024 * 1024;
/// transcript를 세션 id로 폴백 검색할 때 훑는 프로젝트 디렉터리 상한.
const PROJECT_SCAN_MAX: usize = 4_000;
/// rollout을 세션 id로 찾을 때 훑는 날짜 디렉터리 상한(최근부터).
const ROLLOUT_DAY_SCAN_MAX: usize = 60;
/// 못 찾은 로그 경로를 다시 찾는 간격(틱).
const SEARCH_RETRY_TICKS: u32 = 5;
/// mcode 세션 위치를 다시 찾는 간격(틱) — 같은 프로세스에서 세션이 바뀌면
/// (재개·새 세션) 이전 세션의 호출 기록을 읽지 않게 따라간다.
const MCODE_RELOCATE_EVERY: u32 = 5;

fn wall_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// 파일 변경 감지용 (수정 시각 ns, 크기). ns 정밀도라야 같은 밀리초 안에 같은
/// 길이로 다시 저장된 변경을 놓치지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FileStamp {
    modified_ns: u128,
    len: u64,
}

pub(crate) fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified_ns = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some(FileStamp {
        modified_ns,
        len: meta.len(),
    })
}

// ---------------------------------------------------------------------------
// 입력 기록(Codex 전역 설정 변경의 pane 귀속 근거)

/// workload별 마지막 PTY 입력 시각(데몬 단조 ms).
pub struct InputLog(Mutex<Option<HashMap<WorkloadId, u64>>>);

impl InputLog {
    pub const fn new() -> Self {
        Self(Mutex::new(None))
    }

    pub fn note(&self, now_ms: u64, workload_id: &WorkloadId) {
        let mut guard = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if let Some(at) = map.get_mut(workload_id) {
            *at = now_ms;
            return;
        }
        if map.len() >= INPUT_LOG_PRUNE_AT {
            map.retain(|_, at| now_ms.saturating_sub(*at) <= INPUT_RECORD_TTL_MS);
        }
        map.insert(workload_id.clone(), now_ms);
    }

    pub fn forget(&self, workload_id: &WorkloadId) {
        if let Some(map) = self.0.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
            map.remove(workload_id);
        }
    }

    fn last(&self, workload_id: &WorkloadId) -> Option<u64> {
        self.0
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()?
            .get(workload_id)
            .copied()
    }
}

impl Default for InputLog {
    fn default() -> Self {
        Self::new()
    }
}

static INPUT_LOG: InputLog = InputLog::new();

/// 세션 입력이 PTY로 전달될 때(`session.input`) 호출한다.
pub fn note_input(now_ms: u64, workload_id: &WorkloadId) {
    INPUT_LOG.note(now_ms, workload_id);
}

/// 감시에서 빠진 workload의 입력 기록을 지운다.
pub fn forget_input(workload_id: &WorkloadId) {
    INPUT_LOG.forget(workload_id);
}

/// 그 workload에 마지막으로 입력이 전달된 시각(데몬 단조 ms). 자동
/// continue가 "사용자가 에러 뒤 직접 입력했는가"를 가리는 데 쓴다.
pub fn last_input_ms(workload_id: &WorkloadId) -> Option<u64> {
    INPUT_LOG.last(workload_id)
}

// ---------------------------------------------------------------------------
// Codex config.toml 캐시

#[derive(Default)]
struct CodexConfigState {
    path: Option<PathBuf>,
    stamp: Option<FileStamp>,
    text: String,
    loaded: bool,
}

/// 마지막으로 읽은 `config.toml` — 내용 변경만 "변경"으로 센다.
pub struct CodexConfigCache(Mutex<Option<CodexConfigState>>);

impl CodexConfigCache {
    pub const fn new() -> Self {
        Self(Mutex::new(None))
    }

    /// 수정 시각·크기가 바뀌었으면 다시 읽는다. 반환: 직전 로드 대비 **내용**이
    /// 바뀌었는가(첫 로드·경로 변경은 기준선일 뿐 변경이 아니다).
    fn reload(&self, path: Option<&Path>) -> bool {
        let mut guard = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let state = guard.get_or_insert_with(CodexConfigState::default);
        let path_changed = state.path.as_deref() != path;
        let stamp = path.and_then(file_stamp);
        if state.loaded && !path_changed && state.stamp == stamp {
            return false;
        }
        let text = match (path, stamp) {
            (Some(path), Some(stamp)) if stamp.len <= CODEX_CONFIG_READ_MAX => {
                std::fs::read_to_string(path).unwrap_or_default()
            }
            _ => String::new(),
        };
        let changed = state.loaded && !path_changed && text != state.text;
        *state = CodexConfigState {
            path: path.map(Path::to_path_buf),
            stamp,
            text,
            loaded: true,
        };
        changed
    }

    fn observation(&self, profile: Option<&str>) -> ModelObservation {
        self.0
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|state| agent_model::codex_config_model(&state.text, profile))
            .unwrap_or_default()
    }
}

impl Default for CodexConfigCache {
    fn default() -> Self {
        Self::new()
    }
}

static CODEX_CONFIG: CodexConfigCache = CodexConfigCache::new();

// ---------------------------------------------------------------------------
// 틱 문맥

/// 한 틱 동안 쓰는 경로와 공유 캐시.
pub struct ModelContext<'a> {
    pub data_dir: PathBuf,
    pub claude_home: Option<PathBuf>,
    pub codex_home: Option<PathBuf>,
    pub kimi_home: Option<PathBuf>,
    pub kimi_code_home: Option<PathBuf>,
    inputs: &'a InputLog,
    codex_config: &'a CodexConfigCache,
}

impl ModelContext<'static> {
    /// 데몬 실제 경로(`$CLAUDE_CONFIG_DIR`·`$CODEX_HOME` 반영)와 전역 캐시.
    pub fn current(state: &DaemonState) -> Self {
        Self {
            data_dir: state.paths.root().to_path_buf(),
            claude_home: agent_session::claude_home(),
            codex_home: agent_session::codex_home(),
            kimi_home: agent_session::kimi_home(),
            kimi_code_home: agent_session::kimi_code_home(),
            inputs: &INPUT_LOG,
            codex_config: &CODEX_CONFIG,
        }
    }
}

/// `config.toml` 내용이 이번 틱에 바뀌었으면 그 변경의 주인 pane.
/// 틱마다 한 번 부른다(Codex pane이 없어도 기준선을 따라가야 한다).
pub fn codex_config_target(
    ctx: &ModelContext<'_>,
    now_ms: u64,
    codex_workloads: &[WorkloadId],
) -> Option<WorkloadId> {
    let path = ctx.codex_home.as_ref().map(|home| home.join("config.toml"));
    if !ctx.codex_config.reload(path.as_deref()) {
        return None;
    }
    match codex_workloads {
        [] => None,
        [only] => Some(only.clone()),
        many => many
            .iter()
            .filter_map(|id| ctx.inputs.last(id).map(|at| (at, id)))
            .filter(|(at, _)| now_ms.saturating_sub(*at) <= CODEX_CONFIG_ATTRIBUTION_WINDOW_MS)
            .max_by_key(|(at, _)| *at)
            .map(|(_, id)| id.clone()),
    }
}

// ---------------------------------------------------------------------------
// (에이전트, pid)별 추적 상태

#[derive(Debug)]
struct Cached<T> {
    stamp: FileStamp,
    value: T,
}

/// 스탬프가 같으면 다시 읽지 않는다. 파일이 사라지면 캐시를 버린다.
fn refresh_cached<T>(slot: &mut Option<Cached<T>>, path: &Path, load: impl FnOnce(&Path) -> T) {
    match file_stamp(path) {
        None => *slot = None,
        Some(stamp) if slot.as_ref().is_some_and(|cached| cached.stamp == stamp) => {}
        Some(stamp) => {
            *slot = Some(Cached {
                stamp,
                value: load(path),
            })
        }
    }
}

/// 덧붙는 로그에서 뽑아 둔 값과 그 판독기(`agent_model::TailFollower`).
#[derive(Debug)]
struct TailState<T> {
    reader: agent_model::TailFollower,
    value: T,
}

/// [`refresh_cached`]의 로그 꼬리 판. 스탬프가 바뀌면 창 전체가 아니라 지난번
/// 뒤에 붙은 완전한 줄만 읽는다 — 스트리밍 중에는 매 틱 몇 줄이다. 바뀐 것이
/// 있을 때만 (값, 읽은 조각)을 돌려준다. 파일이 없으면 캐시를 버린다.
fn read_tail_state<'a, T>(
    slot: &'a mut Option<Cached<TailState<T>>>,
    path: &Path,
    new: impl FnOnce() -> T,
) -> Option<(&'a mut T, agent_model::TailChunk)> {
    let Some(stamp) = file_stamp(path) else {
        *slot = None;
        return None;
    };
    if slot.as_ref().is_some_and(|cached| cached.stamp == stamp) {
        return None;
    }
    let read = slot
        .get_or_insert_with(|| Cached {
            stamp,
            value: TailState {
                reader: agent_model::TailFollower::default(),
                value: new(),
            },
        })
        .value
        .reader
        .read(path, agent_model::TAIL_READ_MAX);
    let Some(chunk) = read else {
        *slot = None;
        return None;
    };
    let state = slot.as_mut().expect("inserted above");
    state.stamp = stamp;
    Some((&mut state.value.value, chunk))
}

/// transcript 꼬리에서 읽은 모델 사건들 — (줄 시작 오프셋, 사건).
type TranscriptEvents = Vec<(u64, ClaudeModelEvent)>;

/// Codex rollout 꼬리에서 읽은 것 — 세션 설정(모델·effort)과 차례 상태.
#[derive(Debug, Clone, Default)]
struct CodexRollout {
    limits: Option<AgentUsageLimits>,
    model: Option<(u64, ModelObservation)>,
    turn: Option<CodexTurn>,
}

impl CodexRollout {
    /// 읽은 줄들의 값을 합친다. 셋 다 "마지막 기록이 이긴다" — 새 기록이 있을
    /// 때만 바뀐다. 창 밖으로 밀려난 기록은 그대로 둔다: 매 차례 새 기록이
    /// 남으니 아는 값을 지우는 쪽이 잘못이다.
    fn absorb(&mut self, text: &str) {
        if let Some(limits) = crate::agent_usage::codex_rollout_limits(text) {
            self.limits = Some(limits);
        }
        if let Some(model) = agent_model::codex_rollout_model(text) {
            self.model = Some(model);
        }
        if let Some(turn) = agent_model::codex_rollout_turn(text) {
            self.turn = Some(turn);
        }
    }
}

/// 로그 파일 위치 — 못 찾으면 [`SEARCH_RETRY_TICKS`]마다 다시 찾는다.
#[derive(Debug, Default)]
struct LogLocator {
    path: Option<PathBuf>,
    last_search_tick: Option<u32>,
}

impl LogLocator {
    fn locate(&mut self, tick: u32, find: impl FnOnce() -> Option<PathBuf>) -> Option<PathBuf> {
        let due = self
            .last_search_tick
            .is_none_or(|last| tick.wrapping_sub(last) >= SEARCH_RETRY_TICKS);
        if self.path.is_none() && due {
            self.last_search_tick = Some(tick);
            self.path = find();
        }
        self.path.clone()
    }
}

/// 한 (에이전트, pid)의 모델 추적 상태.
#[derive(Debug)]
pub struct ModelWatch {
    /// 이 프로세스를 처음 본 벽시계 ms — 잠정값의 기준 시각.
    started_wall_ms: u64,
    tick: u32,
    launch: Option<LaunchModel>,
    /// pane 시작 시점의 잠정값(실행 인수 > 설정 기본값). 한 번만 잡는다 —
    /// 나중에 바뀐 전역 설정은 이 pane의 기본값이 아니다.
    defaults: Option<ModelObservation>,
    session_id: Option<String>,
    statusline: Option<Cached<Option<(u64, ModelObservation)>>>,
    /// 세션별 사용량 한도 캐시(`data/claude-limits/<session>.json`) — 상태줄
    /// 브리지가 창 내용이 바뀔 때만 재기록하므로 스탬프 게이트가 그대로
    /// 듣는다.
    limits: Option<Cached<Option<AgentUsageLimits>>>,
    transcript_locator: LogLocator,
    transcript: Option<Cached<TailState<TranscriptEvents>>>,
    rollout_locator: LogLocator,
    rollout: Option<Cached<TailState<CodexRollout>>>,
    /// Codex 차례의 마지막으로 안 상태(rollout 꼬리에 차례 기록이 있을 때만 바뀐다 —
    /// 긴 차례로 기록이 꼬리 밖으로 밀려나도 알던 상태를 둔다).
    codex_turn: Option<CodexTurn>,
    /// Codex `/model`의 즉시 저장값을 이 pane에 귀속한 것(벽시계 ms, 값).
    config_change: Option<(u64, ModelObservation)>,
    kimi_config: Option<Cached<Option<agent_model::KimiConfigObservation>>>,
    /// mcode 세션 위치(열린 fd → 세션 id → 세션 디렉터리).
    mcode_session: Option<crate::mcode_model::McodeSession>,
    mcode_session_tick: Option<u32>,
    /// mcode `llm-call.json` — 마지막 LLM 호출의 모델·effort.
    mcode_call: Option<Cached<Option<crate::mcode_model::McodeCall>>>,
    /// mcode `config.yaml` — 표시 이름·기본값.
    mcode_config: Option<Cached<Option<crate::mcode_model::McodeConfig>>>,
    provider: Option<String>,
    current: Option<(ModelObservation, AgentModelSource)>,
}

impl Default for ModelWatch {
    fn default() -> Self {
        Self::new()
    }
}

impl ModelWatch {
    pub fn new() -> Self {
        Self::started_at(wall_ms())
    }

    fn started_at(started_wall_ms: u64) -> Self {
        Self {
            started_wall_ms,
            tick: 0,
            launch: None,
            defaults: None,
            session_id: None,
            statusline: None,
            limits: None,
            transcript_locator: LogLocator::default(),
            transcript: None,
            rollout_locator: LogLocator::default(),
            rollout: None,
            codex_turn: None,
            config_change: None,
            kimi_config: None,
            mcode_session: None,
            mcode_session_tick: None,
            mcode_call: None,
            mcode_config: None,
            provider: None,
            current: None,
        }
    }

    /// 지금 아는 모델·effort와 출처. 한 번도 못 알아냈으면 `None`.
    pub fn current(&self) -> Option<&(ModelObservation, AgentModelSource)> {
        self.current.as_ref()
    }

    pub fn provider(&self) -> Option<&str> {
        self.provider.as_deref()
    }

    /// 복구 대상도 같은 세션이다. fd 열거와 날짜 디렉터리 탐색을 반복하지 않는다.
    pub(crate) fn mcode_session(&self) -> Option<&crate::mcode_model::McodeSession> {
        self.mcode_session.as_ref()
    }

    /// Codex가 rollout에 남긴 차례 기록으로 정한 지금 상태 — Claude 레지스트리의
    /// `status`와 같은 말(`busy`·`idle`)로 준다. 자동 입력의 "응답이 끝나면"이
    /// hook 없이도 차례 끝(busy → idle)을 안다. 기록을 아직 못 봤으면 `None`.
    pub fn codex_turn_status(&self) -> Option<&'static str> {
        self.codex_turn.map(|turn| match turn {
            CodexTurn::Running => "busy",
            CodexTurn::Done => "idle",
        })
    }

    /// 상태줄 브리지가 마지막으로 기록한 사용량 한도 스냅숏(세션별).
    /// 캐시 파일이 없거나 아직 못 읽었으면 `None`.
    pub fn usage_limits(&self) -> Option<AgentUsageLimits> {
        self.limits
            .as_ref()
            .and_then(|cached| cached.value)
            .or_else(|| self.rollout.as_ref()?.value.value.limits)
    }

    /// [`codex_config_target`]이 이 pane을 골랐을 때 — 바뀐 설정을 즉시 반영한다.
    pub fn apply_codex_config_change(&mut self, ctx: &ModelContext<'_>) {
        let profile = self
            .launch
            .as_ref()
            .and_then(|launch| launch.codex_profile.clone());
        let observation = ctx.codex_config.observation(profile.as_deref());
        if !observation.is_empty() {
            self.config_change = Some((wall_ms(), observation));
        }
    }
}

/// 한 틱의 갱신. `brief`는 에이전트 프로세스(실행 인수), `resolved`는 알아낸 세션.
pub fn refresh(
    ctx: &ModelContext<'_>,
    agent: &str,
    brief: Option<&ProcessBrief>,
    resolved: Option<&Resolved>,
    watch: &mut ModelWatch,
) {
    watch.tick = watch.tick.wrapping_add(1);
    if watch.launch.is_none() {
        if let Some(brief) = brief {
            watch.launch = Some(agent_model::launch_model(agent, &brief.cmd));
        }
    }
    if watch.defaults.is_none() {
        watch.defaults = Some(defaults_for(ctx, agent, watch.launch.as_ref()));
    }
    let session_id = resolved.map(|r| r.session_id.as_str());
    if session_id != watch.session_id.as_deref() {
        // 새 세션(재개·/clear 등) — 세션별 로그 캐시는 버리고 pane 수준 값은 둔다.
        watch.session_id = session_id.map(str::to_string);
        watch.statusline = None;
        watch.limits = None;
        watch.transcript = None;
        watch.transcript_locator = LogLocator::default();
        watch.rollout = None;
        watch.codex_turn = None;
        watch.rollout_locator = LogLocator::default();
    }
    let next = match agent {
        "claude" => {
            watch.provider = None;
            claude_current(ctx, resolved, watch)
        }
        "codex" => {
            watch.provider = None;
            codex_current(ctx, resolved, brief.map(|b| b.pid), watch)
        }
        "opencode" => watch
            .defaults
            .clone()
            .filter(|o| !o.is_empty())
            .map(|o| (o, AgentModelSource::Defaults)),
        "kimi" => match kimi_current(ctx, watch) {
            Some((observation, source, provider)) => {
                watch.provider = provider;
                Some((observation, source))
            }
            None => {
                watch.provider = None;
                None
            }
        },
        "mcode" => {
            watch.provider = None;
            mcode_current(brief.map(|b| b.pid), watch)
        }
        _ => {
            watch.provider = None;
            None
        }
    };
    if next.is_some() {
        watch.current = next;
    }
}

/// 잠정값: 실행 인수가 설정 기본값(Codex만 — Claude의 settings.json 기본값은
/// 모델별 effort 때문에 믿을 수 없다)을 덮는다.
fn defaults_for(
    ctx: &ModelContext<'_>,
    agent: &str,
    launch: Option<&LaunchModel>,
) -> ModelObservation {
    let mut observation = match agent {
        "codex" => {
            let path = ctx.codex_home.as_ref().map(|home| home.join("config.toml"));
            ctx.codex_config.reload(path.as_deref());
            ctx.codex_config
                .observation(launch.and_then(|l| l.codex_profile.as_deref()))
        }
        _ => ModelObservation::default(),
    };
    if let Some(launch) = launch {
        if launch.observation.model.is_some() {
            observation.model = launch.observation.model.clone();
        }
        if launch.observation.effort.is_some() {
            observation.effort = launch.observation.effort.clone();
        }
    }
    observation
}

fn claude_current(
    ctx: &ModelContext<'_>,
    resolved: Option<&Resolved>,
    watch: &mut ModelWatch,
) -> Option<(ModelObservation, AgentModelSource)> {
    let defaults = watch.defaults.clone().filter(|o| !o.is_empty());
    let Some(resolved) = resolved else {
        return defaults.map(|o| (o, AgentModelSource::Defaults));
    };
    let session_id = resolved.session_id.as_str();

    let cache_path = agent_model::statusline_cache_path(&ctx.data_dir, session_id);
    refresh_cached(&mut watch.statusline, &cache_path, |path| {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|text| agent_model::parse_statusline_cache(&text))
    });

    let limits_path = crate::agent_usage::limits_cache_path(&ctx.data_dir, session_id);
    let mut read_failed = false;
    refresh_cached(&mut watch.limits, &limits_path, |path| {
        let text = std::fs::read_to_string(path);
        read_failed = text.is_err();
        crate::agent_usage::parse_limits_cache(&text.ok()?)
    });
    // 읽기 실패는 파일이 바뀌지 않아도 다음 틱에 다시 시도한다.
    if read_failed {
        watch.limits = None;
    }

    let tick = watch.tick;
    let transcript = watch.transcript_locator.locate(tick, || {
        claude_transcript_path(
            ctx.claude_home.as_deref()?,
            session_id,
            resolved.cwd.as_deref(),
        )
    });
    if let Some(path) = transcript {
        if let Some((events, chunk)) = read_tail_state(&mut watch.transcript, &path, Vec::new) {
            // 창 전체를 다시 읽었거나 지난번에 미완성이던 줄이 다시 읽혔으면
            // 그 사건들은 지운다.
            let keep = if chunk.full {
                0
            } else {
                events.partition_point(|(start, _)| *start < chunk.start)
            };
            events.truncate(keep);
            events.extend(
                agent_model::claude_transcript_events_at(&chunk.text)
                    .into_iter()
                    .map(|(at, event)| (chunk.start + at, event)),
            );
            // 창(`TAIL_READ_MAX`)밖으로 밀려난 줄의 사건은 버린다 — 매번 창을
            // 다시 읽은 것과 같은 결과다.
            let max = agent_model::TAIL_READ_MAX;
            let aged_out =
                events.partition_point(|(start, _)| chunk.len > max && *start <= chunk.len - max);
            events.drain(..aged_out);
        }
    }

    // 기준: 상태줄 스냅숏과 잠정값 중 더 새로운 것. 그 뒤의 transcript 사건을 적용한다.
    let statusline = watch
        .statusline
        .as_ref()
        .and_then(|cached| cached.value.clone());
    let (base, base_source) = match (statusline, defaults) {
        (Some(line), Some(_)) if line.0 >= watch.started_wall_ms => {
            (Some(line), Some(AgentModelSource::StatusLine))
        }
        (Some(line), None) => (Some(line), Some(AgentModelSource::StatusLine)),
        (_, Some(defaults)) => (
            Some((watch.started_wall_ms, defaults)),
            Some(AgentModelSource::Defaults),
        ),
        (None, None) => (None, None),
    };
    let events = watch
        .transcript
        .as_ref()
        .map(|cached| cached.value.value.as_slice())
        .unwrap_or(&[]);
    let base_at = base.as_ref().map_or(0, |(at, _)| *at);
    let newer_event = events.iter().any(|(_, event)| event.at_ms > base_at);
    let folded = agent_model::fold_claude(base, events.iter().map(|(_, event)| event))?;
    let source = if newer_event {
        AgentModelSource::Transcript
    } else {
        base_source.unwrap_or(AgentModelSource::Transcript)
    };
    Some((folded, source))
}

/// `<claude_home>/projects/<slug(cwd)>/<session>.jsonl`. 프로젝트 디렉터리가 있는데
/// 파일만 없으면 아직 기록 전이다(다음에 다시). 디렉터리 이름 규칙이 다른 경우
/// (긴 경로 등)에만 세션 id로 폴백 검색한다.
pub(crate) fn claude_transcript_path(
    claude_home: &Path,
    session_id: &str,
    cwd: Option<&str>,
) -> Option<PathBuf> {
    let projects = claude_home.join("projects");
    let file_name = format!("{session_id}.jsonl");
    if let Some(cwd) = cwd {
        let dir = projects.join(agent_model::claude_project_slug(cwd));
        let expected = dir.join(&file_name);
        if expected.is_file() {
            return Some(expected);
        }
        if dir.is_dir() {
            return None;
        }
    }
    std::fs::read_dir(&projects)
        .ok()?
        .flatten()
        .take(PROJECT_SCAN_MAX)
        .map(|entry| entry.path().join(&file_name))
        .find(|path| path.is_file())
}

fn kimi_current(
    ctx: &ModelContext<'_>,
    watch: &mut ModelWatch,
) -> Option<(ModelObservation, AgentModelSource, Option<String>)> {
    let launch = watch.launch.as_ref()?;
    let model_override = launch.kimi_model.as_deref();
    if let Some(inline) = launch.kimi_config.as_deref() {
        let parsed = agent_model::kimi_config_model(inline, model_override);
        if parsed.observation.model.is_some() || parsed.provider.is_some() {
            return Some((
                parsed.observation,
                AgentModelSource::Defaults,
                parsed.provider,
            ));
        }
        return None;
    }
    let path = launch.kimi_config_file.clone().or_else(|| {
        let current = ctx.kimi_code_home.as_ref()?.join("config.toml");
        if current.is_file() {
            Some(current)
        } else {
            Some(ctx.kimi_home.as_ref()?.join("config.toml"))
        }
    })?;
    refresh_cached(&mut watch.kimi_config, &path, |path| {
        if file_stamp(path).is_some_and(|stamp| stamp.len > CODEX_CONFIG_READ_MAX) {
            return None;
        }
        std::fs::read_to_string(path)
            .ok()
            .map(|text| agent_model::kimi_config_model(&text, model_override))
    });
    let parsed = watch.kimi_config.as_ref()?.value.clone()?;
    if parsed.observation.model.is_none() && parsed.provider.is_none() {
        return None;
    }
    let source = if model_override.is_some() {
        AgentModelSource::Defaults
    } else {
        AgentModelSource::Config
    };
    Some((parsed.observation, source, parsed.provider))
}

/// mcode의 모델·effort — 세션 위치는 프로세스가 열어 둔 세션 로그에서 찾는다.
fn mcode_current(
    pid: Option<u32>,
    watch: &mut ModelWatch,
) -> Option<(ModelObservation, AgentModelSource)> {
    let pid = pid?;
    mcode_current_from(|| crate::mcode_model::locate(pid), watch)
}

/// 세션 위치 찾기를 주입할 수 있는 mcode 갱신(시험용).
///
/// 값의 우선순위: **마지막 LLM 호출** > 실행 인수(`-m`) > 설정 기본값. 모델
/// 이름은 설정의 표시 이름(`M4`)이 있으면 그것, 없으면 id 그대로다. effort는
/// 호출 기록에 없으면 설정 기본값을 쓰되, 그 모델이 thinking을 지원하지
/// 않으면 붙이지 않는다. 아무 근거도 없으면 `None` — 추측하지 않는다.
fn mcode_current_from(
    locate: impl FnOnce() -> Option<crate::mcode_model::McodeSession>,
    watch: &mut ModelWatch,
) -> Option<(ModelObservation, AgentModelSource)> {
    let tick = watch.tick;
    let due = watch.mcode_session.is_none()
        || watch
            .mcode_session_tick
            .is_none_or(|last| tick.wrapping_sub(last) >= MCODE_RELOCATE_EVERY);
    if due {
        watch.mcode_session_tick = Some(tick);
        let found = locate();
        if found != watch.mcode_session {
            // 다른 세션이다 — 이전 세션의 호출 기록·설정을 버린다.
            watch.mcode_call = None;
            watch.mcode_config = None;
            watch.mcode_session = found;
        }
    }
    let session = watch.mcode_session.clone()?;

    let config_path = session.home.join("config.yaml");
    refresh_cached(
        &mut watch.mcode_config,
        &config_path,
        crate::mcode_model::McodeConfig::read,
    );
    let config = watch
        .mcode_config
        .as_ref()
        .and_then(|cached| cached.value.clone())
        .unwrap_or_default();

    let call_path = session.dir.join("llm-call.json");
    refresh_cached(
        &mut watch.mcode_call,
        &call_path,
        crate::mcode_model::read_llm_call,
    );
    let call = watch
        .mcode_call
        .as_ref()
        .and_then(|cached| cached.value.clone());

    let model_id = call
        .as_ref()
        .and_then(|call| call.model.clone())
        .or_else(|| {
            watch
                .launch
                .as_ref()
                .and_then(|launch| launch.observation.model.clone())
                .map(|id| crate::mcode_model::model_id(&id))
        })
        .or_else(|| config.default_model().map(str::to_string));
    let model = model_id
        .as_deref()
        .map(|id| config.display_name(id).unwrap_or_else(|| id.to_string()));
    let effort = call
        .as_ref()
        .and_then(|call| call.effort.clone())
        .or_else(|| {
            model_id
                .as_deref()
                .and_then(|id| config.model_default_effort(id))
        });
    let observation = ModelObservation { model, effort };
    if observation.is_empty() {
        return None;
    }
    // 호출 기록은 세션이 스스로 남긴 기록이라 `Transcript`로 싣는다(잠정값 아님).
    let source = if call.is_some() {
        AgentModelSource::Transcript
    } else {
        AgentModelSource::Defaults
    };
    Some((observation, source))
}

fn codex_current(
    ctx: &ModelContext<'_>,
    resolved: Option<&Resolved>,
    pid: Option<u32>,
    watch: &mut ModelWatch,
) -> Option<(ModelObservation, AgentModelSource)> {
    // (시각, 동률 우선순위, 값, 출처) — 가장 새로운 것이 이긴다.
    let mut candidates: Vec<(u64, u8, ModelObservation, AgentModelSource)> = Vec::with_capacity(3);
    if let Some(defaults) = watch.defaults.clone() {
        candidates.push((
            watch.started_wall_ms,
            0,
            defaults,
            AgentModelSource::Defaults,
        ));
    }
    if let Some((at, observation)) = watch.config_change.clone() {
        candidates.push((at, 1, observation, AgentModelSource::Config));
    }
    if let Some(resolved) = resolved {
        let session_id = resolved.session_id.as_str();
        let tick = watch.tick;
        let rollout = watch.rollout_locator.locate(tick, || {
            find_codex_rollout(ctx.codex_home.as_deref()?, session_id, pid)
        });
        if let Some(path) = rollout {
            if let Some((rollout, chunk)) =
                read_tail_state(&mut watch.rollout, &path, CodexRollout::default)
            {
                if chunk.full {
                    *rollout = CodexRollout::default();
                }
                rollout.absorb(&chunk.text);
            }
        }
        if let Some(turn) = watch
            .rollout
            .as_ref()
            .and_then(|cached| cached.value.value.turn)
        {
            watch.codex_turn = Some(turn);
        }
        if let Some((at, observation)) = watch
            .rollout
            .as_ref()
            .and_then(|cached| cached.value.value.model.clone())
        {
            candidates.push((at, 2, observation, AgentModelSource::Rollout));
        }
    }
    candidates
        .into_iter()
        .filter(|(_, _, observation, _)| !observation.is_empty())
        .max_by_key(|(at, rank, _, _)| (*at, *rank))
        .map(|(_, _, observation, source)| (observation, source))
}

/// 세션 id의 rollout 파일. 열린 파일(구버전)을 먼저 보고, 없으면
/// `<codex_home>/sessions/YYYY/MM/DD/`를 최근 날짜부터 훑는다.
pub(crate) fn find_codex_rollout(
    codex_home: &Path,
    session_id: &str,
    pid: Option<u32>,
) -> Option<PathBuf> {
    let suffix = format!("{session_id}.jsonl");
    let is_match = |path: &Path| {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("rollout-") && name.ends_with(&suffix))
    };
    if let Some(pid) = pid {
        if let Some(paths) = term_platform::proc_fds::open_file_paths(pid) {
            for path in &paths {
                let path: &Path = path.as_ref();
                if is_match(path) {
                    return Some(path.to_path_buf());
                }
            }
        }
    }
    let mut scanned = 0usize;
    for year in dirs_desc(&codex_home.join("sessions")) {
        for month in dirs_desc(&year) {
            for day in dirs_desc(&month) {
                scanned += 1;
                if scanned > ROLLOUT_DAY_SCAN_MAX {
                    return None;
                }
                let Ok(entries) = std::fs::read_dir(&day) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let path = entry.path();
                    if is_match(&path) {
                        return Some(path);
                    }
                }
            }
        }
    }
    None
}

/// 하위 디렉터리를 이름 역순으로(날짜 디렉터리 = 최신 먼저).
pub(crate) fn dirs_desc(dir: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|p| p.is_dir())
                .collect()
        })
        .unwrap_or_default();
    dirs.sort();
    dirs.reverse();
    dirs
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcode_model::McodeSession;
    use term_contracts::agent_session::AgentSessionSource;

    const SESSION: &str = "6d0d2c32-3575-4e13-a11d-c9dad4cb85e1";

    struct Env {
        root: PathBuf,
        inputs: InputLog,
        config: CodexConfigCache,
    }

    impl Env {
        fn new(tag: &str) -> Self {
            let root =
                std::env::temp_dir().join(format!("model-watch-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            Self {
                root,
                inputs: InputLog::new(),
                config: CodexConfigCache::new(),
            }
        }

        fn ctx(&self) -> ModelContext<'_> {
            ModelContext {
                data_dir: self.root.join("iyagi"),
                claude_home: Some(self.root.join("claude")),
                codex_home: Some(self.root.join("codex")),
                kimi_home: Some(self.root.join("kimi")),
                kimi_code_home: Some(self.root.join("kimi-code")),
                inputs: &self.inputs,
                codex_config: &self.config,
            }
        }

        fn write(&self, relative: &str, text: &str) {
            let path = self.root.join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
    }

    impl Drop for Env {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn resolved(session_id: &str, cwd: &str) -> Resolved {
        Resolved {
            session_id: session_id.to_string(),
            name: None,
            status: None,
            cwd: Some(cwd.to_string()),
            title: None,
            source: AgentSessionSource::Registry,
        }
    }

    fn brief(pid: u32, cmd: &[&str]) -> ProcessBrief {
        ProcessBrief {
            pid,
            ppid: 1,
            name: cmd[0].to_string(),
            exe: None,
            cmd: cmd.iter().map(|s| s.to_string()).collect(),
        }
    }

    fn workload(n: u8) -> WorkloadId {
        serde_json::from_value(serde_json::json!(format!(
            "00000000-0000-4000-8000-0000000000{n:02}"
        )))
        .unwrap()
    }

    fn observed(watch: &ModelWatch) -> (Option<&str>, Option<&str>, Option<AgentModelSource>) {
        match watch.current() {
            Some((o, s)) => (o.model.as_deref(), o.effort.as_deref(), Some(*s)),
            None => (None, None, None),
        }
    }

    #[test]
    fn claude_launch_arguments_are_provisional_until_the_session_speaks() {
        let env = Env::new("claude-launch");
        let ctx = env.ctx();
        let mut watch = ModelWatch::started_at(1_000);
        let process = brief(7, &["claude", "--model", "sonnet", "--effort", "high"]);
        refresh(&ctx, "claude", Some(&process), None, &mut watch);
        assert_eq!(
            observed(&watch),
            (
                Some("sonnet"),
                Some("high"),
                Some(AgentModelSource::Defaults)
            )
        );
    }

    #[test]
    fn claude_statusline_and_transcript_reflect_model_and_effort_changes() {
        let env = Env::new("claude-live");
        let ctx = env.ctx();
        let cwd = "/work/proj";
        let session = resolved(SESSION, cwd);
        let mut watch = ModelWatch::started_at(1_000);

        // 시작 직후 상태줄(실측: 첫 실행) — Sonnet 5 · high.
        let cache = agent_model::statusline_cache_path(&ctx.data_dir, SESSION);
        let write_cache = |observation: ModelObservation, at: u64| {
            std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
            std::fs::write(
                &cache,
                agent_model::statusline_cache_value(&observation, at).to_string(),
            )
            .unwrap();
        };
        write_cache(
            ModelObservation {
                model: Some("Sonnet 5".into()),
                effort: Some("high".into()),
            },
            2_000,
        );
        refresh(&ctx, "claude", None, Some(&session), &mut watch);
        assert_eq!(
            observed(&watch),
            (
                Some("Sonnet 5"),
                Some("high"),
                Some(AgentModelSource::StatusLine)
            )
        );

        // `/effort xhigh` — transcript 로컬 명령 항목(상태줄보다 새로움). 프로젝트
        // 디렉터리는 transcript와 함께 생기므로 검색 재시도 간격을 넘겨 다시 찾는다.
        env.write(
            &format!("claude/projects/-work-proj/{SESSION}.jsonl"),
            &format!(
                "{}\n",
                r#"{"type":"user","timestamp":"2026-09-13T00:02:49.504Z","message":{"role":"user","content":"<local-command-stdout>Set effort level to xhigh (saved as your default for new sessions)</local-command-stdout>"}}"#
            ),
        );
        for _ in 0..SEARCH_RETRY_TICKS {
            refresh(&ctx, "claude", None, Some(&session), &mut watch);
        }
        assert_eq!(
            observed(&watch),
            (
                Some("Sonnet 5"),
                Some("xhigh"),
                Some(AgentModelSource::Transcript)
            )
        );

        // `/model opus[1m]` — 상태줄이 더 새로운 전체 스냅숏을 싣는다.
        write_cache(
            ModelObservation {
                model: Some("Opus 5 (1M context)".into()),
                effort: Some("xhigh".into()),
            },
            4_102_444_800_000,
        );
        refresh(&ctx, "claude", None, Some(&session), &mut watch);
        assert_eq!(
            observed(&watch),
            (
                Some("Opus 5 (1M context)"),
                Some("xhigh"),
                Some(AgentModelSource::StatusLine)
            )
        );
    }

    #[test]
    fn usage_limits_retry_after_read_error_without_stamp_change() {
        let env = Env::new("claude-limits-retry");
        let ctx = env.ctx();
        let session = resolved(SESSION, "/work/proj");
        let mut watch = ModelWatch::started_at(1_000);
        let cache = crate::agent_usage::limits_cache_path(&ctx.data_dir, SESSION);
        std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
        let limits = AgentUsageLimits {
            provider_window: None,
            five_hour: Some(term_contracts::snapshot::AgentUsageLimitWindow {
                used_percent: 100,
                resets_at_unix_ms: None,
            }),
            seven_day: None,
            observed_at_unix_ms: 5_000,
        };
        let data = serde_json::to_vec(&limits).unwrap();
        // Simulate a failed UTF-8 read followed by a successful read of the same size and mtime.
        std::fs::write(&cache, vec![0xff; data.len()]).unwrap();
        let modified = std::fs::metadata(&cache).unwrap().modified().unwrap();
        let stamp = file_stamp(&cache).unwrap();
        refresh(&ctx, "claude", None, Some(&session), &mut watch);
        assert!(watch.usage_limits().is_none());

        std::fs::write(&cache, data).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&cache)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(file_stamp(&cache), Some(stamp));
        refresh(&ctx, "claude", None, Some(&session), &mut watch);
        assert_eq!(watch.usage_limits(), Some(limits));
    }

    #[test]
    fn usage_limits_follow_the_session_cache_and_reset_on_session_change() {
        use term_contracts::snapshot::AgentUsageLimitWindow;

        let env = Env::new("claude-limits");
        let ctx = env.ctx();
        let cwd = "/work/proj";
        let session = resolved(SESSION, cwd);
        let mut watch = ModelWatch::started_at(1_000);

        // 캐시가 없으면 한도도 없다.
        refresh(&ctx, "claude", None, Some(&session), &mut watch);
        assert!(watch.usage_limits().is_none());

        // 차단 스냅숏이 기록되면 다음 틱에 반영한다.
        let blocked = AgentUsageLimits {
            provider_window: None,
            five_hour: Some(AgentUsageLimitWindow {
                used_percent: 100,
                resets_at_unix_ms: Some(1_790_000_000_000),
            }),
            seven_day: None,
            observed_at_unix_ms: 5_000,
        };
        let cache = crate::agent_usage::limits_cache_path(&ctx.data_dir, SESSION);
        std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
        std::fs::write(&cache, serde_json::to_string(&blocked).unwrap()).unwrap();
        refresh(&ctx, "claude", None, Some(&session), &mut watch);
        assert_eq!(watch.usage_limits(), Some(blocked));

        // 해제된 창으로 재기록되면 즉시 따라간다(배지 소거 경로).
        let cleared = AgentUsageLimits {
            provider_window: None,
            five_hour: Some(AgentUsageLimitWindow {
                used_percent: 40,
                resets_at_unix_ms: Some(1_790_003_600_000),
            }),
            seven_day: None,
            observed_at_unix_ms: 6_000,
        };
        std::fs::write(&cache, serde_json::to_string(&cleared).unwrap()).unwrap();
        refresh(&ctx, "claude", None, Some(&session), &mut watch);
        assert_eq!(watch.usage_limits(), Some(cleared));

        // 세션이 바뀌면(재개) 세션별 캐시를 버린다 — 새 세션의 캐시가
        // 나타나기 전까지 알던 값도 없다.
        let next = resolved("8ac36a9f-d471-59af-b3e6-1351aa4adb8b", cwd);
        refresh(&ctx, "claude", None, Some(&next), &mut watch);
        assert!(watch.usage_limits().is_none());
    }

    /// transcript가 자라면 붙은 줄만 읽는다(`agent_model::TailFollower`). 읽는
    /// 양은 직접 못 재니 결과로 잰다: 미완성 줄과 같은 자리의 다시 쓰기, 그리고
    /// 창(256 KiB)에서 밀려난 줄의 사건이 매번 창을 다시 읽은 것과 같게 버려지는가.
    #[test]
    fn claude_transcript_follows_appended_lines_a_rewrite_and_the_window() {
        let env = Env::new("claude-append");
        let ctx = env.ctx();
        let cwd = "/work/proj";
        let session = resolved(SESSION, cwd);
        let process = brief(7, &["claude", "--model", "sonnet"]);
        let path = env
            .root
            .join(format!("claude/projects/-work-proj/{SESSION}.jsonl"));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let assistant = |model: &str, second: u8| {
            format!(
                r#"{{"type":"assistant","timestamp":"2026-09-13T00:00:{second:02}.000Z","message":{{"model":"{model}"}},"effort":"high"}}"#
            )
        };
        // 줄 하나가 142바이트다 — 1100줄이 약 156 KB.
        let filler = |lines: usize| {
            format!(
                "{}\n",
                r#"{"type":"user","message":{"content":"0123456789012345678901234567890123456789012345678901234567890123456789012345678901"}}"#.repeat(lines)
            )
        };
        let append = |text: &str| {
            use std::io::Write as _;
            std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap()
                .write_all(text.as_bytes())
                .unwrap();
        };
        let mut watch = ModelWatch::started_at(1_000);
        let tick =
            |watch: &mut ModelWatch| refresh(&ctx, "claude", Some(&process), Some(&session), watch);

        std::fs::write(&path, assistant("claude-opus-5", 1)).unwrap();
        for _ in 0..SEARCH_RETRY_TICKS {
            tick(&mut watch);
        }
        assert_eq!(
            observed(&watch),
            (
                Some("claude-opus-5"),
                Some("high"),
                Some(AgentModelSource::Transcript)
            )
        );

        // 미완성 줄은 아직 사건이 아니다 — 완성되면 그때 읽는다.
        append(&format!("\n{}", assistant("claude-haiku-4-5", 2)));
        tick(&mut watch);
        assert_eq!(observed(&watch).0, Some("claude-opus-5"));
        append("\n");
        tick(&mut watch);
        assert_eq!(observed(&watch).0, Some("claude-haiku-4-5"));

        // 같은 자리에 다른 내용이(더 길게) 다시 쓰였다 — 붙은 것만 읽으면 놓친다.
        std::fs::write(
            &path,
            format!("{}\n{}", assistant("claude-sonnet-4-5", 3), filler(100)),
        )
        .unwrap();
        tick(&mut watch);
        assert_eq!(observed(&watch).0, Some("claude-sonnet-4-5"));

        // 창(256 KiB)안에서는 사건이 살아 있고, 창 밖으로 밀려나면 매번 창을 다시
        // 읽은 것처럼 지워진다 — 실행 인수의 잠정값으로 돌아간다.
        append(&filler(1100));
        tick(&mut watch);
        assert_eq!(observed(&watch).0, Some("claude-sonnet-4-5"));
        append(&filler(1100));
        tick(&mut watch);
        assert_eq!(
            observed(&watch),
            (Some("sonnet"), None, Some(AgentModelSource::Defaults))
        );
    }

    #[test]
    fn claude_transcript_fallback_finds_the_session_under_an_unexpected_project_dir() {
        let env = Env::new("claude-scan");
        env.write(
            &format!("claude/projects/-truncated-long-path-abc123/{SESSION}.jsonl"),
            &format!(
                "{}\n",
                r#"{"type":"user","timestamp":"2026-09-13T00:02:54.875Z","message":{"content":"<local-command-stdout>Set model to `Opus 5 (1M context)` and saved as your default for new sessions</local-command-stdout>"}}"#
            ),
        );
        let ctx = env.ctx();
        let mut watch = ModelWatch::started_at(1_000);
        refresh(
            &ctx,
            "claude",
            None,
            Some(&resolved(SESSION, "/some/very/long/path")),
            &mut watch,
        );
        assert_eq!(
            observed(&watch),
            (
                Some("Opus 5 (1M context)"),
                None,
                Some(AgentModelSource::Transcript)
            )
        );
    }

    #[test]
    fn codex_model_selection_is_attributed_to_the_pane_that_typed_it() {
        let env = Env::new("codex-config");
        env.write(
            "codex/config.toml",
            "model = \"gpt-5.6-sol\"\nmodel_reasoning_effort = \"high\"\n",
        );
        let ctx = env.ctx();
        let (a, b) = (workload(1), workload(2));
        let mut watch_a = ModelWatch::started_at(1_000);
        let mut watch_b = ModelWatch::started_at(1_000);
        let process = brief(9, &["codex"]);

        // 첫 틱: 기준선 로드(변경 아님) + 각 pane의 시작 시점 기본값.
        assert_eq!(
            codex_config_target(&ctx, 10_000, &[a.clone(), b.clone()]),
            None
        );
        refresh(&ctx, "codex", Some(&process), None, &mut watch_a);
        refresh(&ctx, "codex", Some(&process), None, &mut watch_b);
        assert_eq!(
            observed(&watch_a),
            (
                Some("gpt-5.6-sol"),
                Some("high"),
                Some(AgentModelSource::Defaults)
            )
        );

        // pane b에서 `/model` → config.toml 즉시 교체. 마지막 입력은 b.
        env.inputs.note(20_000, &a);
        env.inputs.note(29_000, &b);
        env.write(
            "codex/config.toml",
            "model = \"gpt-6-astra\"\nmodel_reasoning_effort = \"medium\"\n",
        );
        let target = codex_config_target(&ctx, 30_000, &[a.clone(), b.clone()]);
        assert_eq!(target, Some(b.clone()));
        watch_b.apply_codex_config_change(&ctx);
        refresh(&ctx, "codex", Some(&process), None, &mut watch_a);
        refresh(&ctx, "codex", Some(&process), None, &mut watch_b);
        assert_eq!(
            observed(&watch_b),
            (
                Some("gpt-6-astra"),
                Some("medium"),
                Some(AgentModelSource::Config)
            )
        );
        assert_eq!(
            observed(&watch_a),
            (
                Some("gpt-5.6-sol"),
                Some("high"),
                Some(AgentModelSource::Defaults)
            ),
            "다른 pane의 세션은 바뀌지 않았다"
        );

        // 다음 턴의 rollout 기록(더 새로움)이 권위 있는 값이다.
        env.write(
            &format!("codex/sessions/2026/09/13/rollout-2026-09-13T00-00-00-{SESSION}.jsonl"),
            &format!(
                "{}\n",
                r#"{"timestamp":"2100-01-01T00:00:00.000Z","type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"gpt-5.5","reasoning_effort":"low"}}}"#
            ),
        );
        refresh(
            &ctx,
            "codex",
            Some(&process),
            Some(&resolved(SESSION, "/w")),
            &mut watch_b,
        );
        assert_eq!(
            observed(&watch_b),
            (
                Some("gpt-5.5"),
                Some("low"),
                Some(AgentModelSource::Rollout)
            )
        );
    }

    /// Codex의 작업 상태는 rollout의 차례 기록에서 온다 — hook 없이도 차례 끝을 안다.
    #[test]
    fn codex_turn_status_follows_the_rollout_turn_records() {
        let env = Env::new("codex-turn");
        let ctx = env.ctx();
        let process = brief(9, &["codex"]);
        let session = resolved(SESSION, "/w");
        let path = format!("codex/sessions/2026/12/05/rollout-2026-12-05T09-23-39-{SESSION}.jsonl");
        let started = r#"{"timestamp":"2026-12-05T09:23:39.508Z","type":"event_msg","payload":{"type":"task_started","turn_id":"t1"}}"#;
        let done = r#"{"timestamp":"2026-12-05T09:23:42.321Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"t1","last_agent_message":"OK"}}"#;
        let mut watch = ModelWatch::started_at(1_000);

        refresh(&ctx, "codex", Some(&process), Some(&session), &mut watch);
        assert_eq!(watch.codex_turn_status(), None, "기록이 없으면 모른다");

        // 못 찾은 rollout은 몇 틱마다 다시 찾는다.
        env.write(&path, &format!("{started}\n"));
        for _ in 0..SEARCH_RETRY_TICKS {
            refresh(&ctx, "codex", Some(&process), Some(&session), &mut watch);
        }
        assert_eq!(watch.codex_turn_status(), Some("busy"));

        // 긴 차례 — 차례 기록이 꼬리 밖으로 밀려나도 알던 상태를 둔다.
        let filler = format!(
            "{}\n",
            r#"{"type":"response_item","payload":{"type":"function_call_output","output":"x"}}"#
        )
        .repeat(4_000);
        env.write(&path, &format!("{started}\n{filler}"));
        refresh(&ctx, "codex", Some(&process), Some(&session), &mut watch);
        assert_eq!(watch.codex_turn_status(), Some("busy"));

        env.write(&path, &format!("{started}\n{filler}{done}\n"));
        refresh(&ctx, "codex", Some(&process), Some(&session), &mut watch);
        assert_eq!(watch.codex_turn_status(), Some("idle"));

        // 다른 세션(재개·/new)이면 그 세션의 기록을 볼 때까지 모른다.
        refresh(
            &ctx,
            "codex",
            Some(&process),
            Some(&resolved("8ac36a9f-d471-59af-b3e6-1351aa4adb8b", "/w")),
            &mut watch,
        );
        assert_eq!(watch.codex_turn_status(), None);
    }

    #[test]
    fn kimi_model_and_provider_follow_the_active_config() {
        let env = Env::new("kimi-config");
        env.write(
            "kimi-code/config.toml",
            "default_model = \"kimi-code/k3\"\n[providers.\"managed:kimi-code\"]\ntype = \"kimi\"\nbase_url = \"https://api.kimi.com/coding/v1\"\n[models.\"kimi-code/k3\"]\nprovider = \"managed:kimi-code\"\nmodel = \"k3\"\ndisplay_name = \"K3\"\n",
        );
        let ctx = env.ctx();
        let process = brief(9, &["kimi"]);
        let mut watch = ModelWatch::started_at(1_000);
        refresh(&ctx, "kimi", Some(&process), None, &mut watch);
        assert_eq!(observed(&watch).0, Some("K3"));
        assert_eq!(watch.provider(), Some("Kimi Code"));

        env.write(
            "kimi-code/config.toml",
            "default_model = \"gpt\"\n[providers.openai]\ntype = \"openai_responses\"\n[models.gpt]\nprovider = \"openai\"\nmodel = \"gpt-4.1\"\n",
        );
        refresh(&ctx, "kimi", Some(&process), None, &mut watch);
        assert_eq!(observed(&watch).0, Some("gpt-4.1"));
        assert_eq!(watch.provider(), Some("openai"));
    }

    #[test]
    fn kimi_inline_config_is_read_without_the_default_files() {
        let env = Env::new("kimi-inline");
        let ctx = env.ctx();
        let inline = r#"{"default_model":"main","providers":{"moonshot":{"type":"kimi","base_url":"https://api.moonshot.ai/v1"}},"models":{"main":{"provider":"moonshot","model":"kimi-k3.1-pro"}}}"#;
        let process = brief(9, &["kimi", "--config", inline]);
        let mut watch = ModelWatch::started_at(1_000);
        refresh(&ctx, "kimi", Some(&process), None, &mut watch);
        assert_eq!(observed(&watch).0, Some("kimi-k3.1-pro"));
        assert_eq!(watch.provider(), Some("Kimi Open Platform"));
    }

    #[test]
    fn codex_config_change_without_a_recent_typist_is_not_guessed() {
        let env = Env::new("codex-stale");
        env.write("codex/config.toml", "model = \"gpt-5.6-sol\"\n");
        let ctx = env.ctx();
        let (a, b) = (workload(3), workload(4));
        assert_eq!(codex_config_target(&ctx, 0, &[a.clone(), b.clone()]), None);
        env.inputs.note(1_000, &a);
        // 길이가 다른 내용 — 파일 시스템 시각 정밀도와 무관하게 결정적이다.
        env.write("codex/config.toml", "model = \"gpt-6-astra-x\"\n");
        assert_eq!(
            codex_config_target(
                &ctx,
                1_000 + CODEX_CONFIG_ATTRIBUTION_WINDOW_MS + 1,
                &[a, b]
            ),
            None,
            "창 밖의 입력은 근거가 아니다 — 다음 턴 rollout을 기다린다"
        );
        // 내용이 같은 재저장은 변경이 아니다.
        std::thread::sleep(std::time::Duration::from_millis(5));
        env.write("codex/config.toml", "model = \"gpt-6-astra-x\"\n");
        assert_eq!(codex_config_target(&ctx, 0, &[workload(5)]), None);
    }

    #[test]
    fn input_log_keeps_the_latest_time_and_forgets_on_request() {
        let log = InputLog::new();
        let id = workload(6);
        log.note(5, &id);
        log.note(9, &id);
        assert_eq!(log.last(&id), Some(9));
        log.forget(&id);
        assert_eq!(log.last(&id), None);
    }

    // ---------------------------------------------------------------- mcode

    const MCODE_CONFIG: &str = r#"
defaultModel: minimax/MiniMax-M4
provider:
  minimax:
    models:
      MiniMax-M4:
        name: M4
        thinking:
          defaultEffort: max
      MiniMax-M3.1-Flash:
        name: M3.1-Flash
        thinking:
          defaultEffort: default
      MiniMax-M3:
        name: M3
defaultModelThinking:
  effort: high
"#;

    impl Env {
        /// mcode 세션 디렉터리(`<home>/v2/sessions/<Y>/<M>/<D>/…-session_<base64url(id)>`).
        fn mcode_session(&self, session_id: &str) -> McodeSession {
            use base64::engine::general_purpose::URL_SAFE_NO_PAD;
            use base64::Engine as _;
            let encoded = URL_SAFE_NO_PAD.encode(session_id.as_bytes());
            let home = self.root.join("minimax");
            let dir = home
                .join("v2/sessions/2026/12/13")
                .join(format!("10-00-00-000-session_{encoded}"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(
                dir.join("manifest.json"),
                format!(r#"{{"sessionId":"{session_id}"}}"#),
            )
            .unwrap();
            McodeSession {
                home,
                session_id: session_id.to_string(),
                dir,
            }
        }
    }

    fn mcode_launch(argv: &[&str]) -> Option<agent_model::LaunchModel> {
        Some(agent_model::launch_model(
            "mcode",
            &argv.iter().map(|arg| arg.to_string()).collect::<Vec<_>>(),
        ))
    }

    fn mcode_value(
        current: Option<(ModelObservation, AgentModelSource)>,
    ) -> (Option<String>, Option<String>, Option<AgentModelSource>) {
        current
            .map(|(observation, source)| (observation.model, observation.effort, Some(source)))
            .unwrap_or((None, None, None))
    }

    #[test]
    fn mcode_call_record_beats_launch_arguments_and_config() {
        let env = Env::new("mcode-call");
        env.write("minimax/config.yaml", MCODE_CONFIG);
        let session = env.mcode_session("mvs_call");
        std::fs::write(
            session.dir.join("llm-call.json"),
            r#"{"model":"MiniMax-M3.1-Flash","thinkingLevel":"default","systemPrompt":"x"}"#,
        )
        .unwrap();

        let mut watch = ModelWatch::started_at(1_000);
        watch.launch = mcode_launch(&["mcode", "-m", "minimax/MiniMax-M4"]);
        let current = mcode_current_from(|| Some(session.clone()), &mut watch);
        assert_eq!(
            mcode_value(current),
            (
                Some("M3.1-Flash".to_string()),
                Some("default".to_string()),
                Some(AgentModelSource::Transcript)
            ),
            "마지막 호출의 실제 인자가 가장 정확하다"
        );
    }

    #[test]
    fn mcode_without_a_call_record_is_provisional() {
        let env = Env::new("mcode-provisional");
        env.write("minimax/config.yaml", MCODE_CONFIG);
        let session = env.mcode_session("mvs_new");

        // 설정 기본값.
        let mut watch = ModelWatch::started_at(1_000);
        let current = mcode_current_from(|| Some(session.clone()), &mut watch);
        assert_eq!(
            mcode_value(current),
            (
                Some("M4".to_string()),
                Some("max".to_string()),
                Some(AgentModelSource::Defaults)
            )
        );

        // 실행 인수가 설정 기본값을 덮는다.
        let mut watch = ModelWatch::started_at(1_000);
        watch.launch = mcode_launch(&["mcode", "-m", "minimax/MiniMax-M3.1-Flash"]);
        let current = mcode_current_from(|| Some(session.clone()), &mut watch);
        assert_eq!(
            mcode_value(current),
            (
                Some("M3.1-Flash".to_string()),
                Some("default".to_string()),
                Some(AgentModelSource::Defaults)
            )
        );

        // thinking을 지원하지 않는 모델에는 effort를 붙이지 않는다.
        let mut watch = ModelWatch::started_at(1_000);
        watch.launch = mcode_launch(&["mcode", "-m", "minimax/MiniMax-M3"]);
        let current = mcode_current_from(|| Some(session.clone()), &mut watch);
        assert_eq!(
            mcode_value(current),
            (
                Some("M3".to_string()),
                None,
                Some(AgentModelSource::Defaults)
            )
        );
    }

    #[test]
    fn mcode_value_follows_the_call_record_file() {
        let env = Env::new("mcode-follow");
        env.write("minimax/config.yaml", MCODE_CONFIG);
        let session = env.mcode_session("mvs_follow");
        let record = session.dir.join("llm-call.json");
        std::fs::write(&record, r#"{"model":"MiniMax-M4","thinkingLevel":"max"}"#).unwrap();

        let mut watch = ModelWatch::started_at(1_000);
        assert_eq!(
            mcode_value(mcode_current_from(|| Some(session.clone()), &mut watch)),
            (
                Some("M4".to_string()),
                Some("max".to_string()),
                Some(AgentModelSource::Transcript)
            )
        );

        // /model·/effort 뒤 다음 호출에서 기록이 바뀌면 따라간다.
        std::thread::sleep(std::time::Duration::from_millis(5));
        std::fs::write(
            &record,
            r#"{"model":"MiniMax-M3.1-Flash","thinkingLevel":"default"}"#,
        )
        .unwrap();
        assert_eq!(
            mcode_value(mcode_current_from(|| Some(session.clone()), &mut watch)),
            (
                Some("M3.1-Flash".to_string()),
                Some("default".to_string()),
                Some(AgentModelSource::Transcript)
            )
        );

        // 기록이 사라지면 잠정값으로 물러난다.
        std::fs::remove_file(&record).unwrap();
        assert_eq!(
            mcode_value(mcode_current_from(|| Some(session.clone()), &mut watch)),
            (
                Some("M4".to_string()),
                Some("max".to_string()),
                Some(AgentModelSource::Defaults)
            )
        );
    }

    #[test]
    fn mcode_session_change_drops_the_previous_call_record() {
        let env = Env::new("mcode-resume");
        env.write("minimax/config.yaml", MCODE_CONFIG);
        let first = env.mcode_session("mvs_first");
        let second = env.mcode_session("mvs_second");
        std::fs::write(
            first.dir.join("llm-call.json"),
            r#"{"model":"MiniMax-M3.1-Flash","thinkingLevel":"default"}"#,
        )
        .unwrap();

        let mut watch = ModelWatch::started_at(1_000);
        watch.tick = 1;
        assert_eq!(
            mcode_value(mcode_current_from(|| Some(first.clone()), &mut watch)),
            (
                Some("M3.1-Flash".to_string()),
                Some("default".to_string()),
                Some(AgentModelSource::Transcript)
            )
        );

        // 같은 프로세스에서 세션이 바뀌면(재개·새 세션) 이전 세션의 기록을 읽지 않는다.
        watch.tick = 1 + MCODE_RELOCATE_EVERY;
        assert_eq!(
            mcode_value(mcode_current_from(|| Some(second.clone()), &mut watch)),
            (
                Some("M4".to_string()),
                Some("max".to_string()),
                Some(AgentModelSource::Defaults)
            )
        );
    }

    #[test]
    fn mcode_without_a_session_reports_nothing() {
        let mut watch = ModelWatch::started_at(1_000);
        assert_eq!(
            mcode_value(mcode_current_from(|| None, &mut watch)),
            (None, None, None)
        );
        assert_eq!(
            mcode_value(mcode_current(None, &mut watch)),
            (None, None, None)
        );
    }
}
