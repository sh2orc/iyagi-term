//! No file contents, prompts, or approvals on disk. Rebuild and compare the
//! exact masked request at dispatch, then use that buffer for one HTTP call.
use super::*;
use sha2::{Digest, Sha256};
use std::sync::atomic::AtomicU8;
use term_contracts::automation_context::{
    AutomationContextRequest as Request, AutomationContextResult as Response, ContextEditorFile,
    ContextSource, ContextStatus as Status,
};

const READY: u8 = 0;
const QUEUED: u8 = 1;
const SENDING: u8 = 2;
const COMPLETED: u8 = 3;
const FAILED: u8 = 4;
const CANCELLED: u8 = 5;
const EXPIRED: u8 = 6;
// Store the outcome and cause in one transition so a concurrent cancellation
// cannot acquire a failure reason from a late provider response.
const RATE_LIMITED: u8 = 7;
const AUTH_FAILED: u8 = 8;
const QUOTA_EXHAUSTED: u8 = 9;
const REQUEST_REJECTED: u8 = 10;
const BUDGET_EXHAUSTED: u8 = 11;
const MAX_TOKENS_REJECTED: u8 = 12;
const EMPTY_REPLY: u8 = 13;
const REPLY_TOO_LONG: u8 = 14;
const TTL: u64 = 120_000;
const FILE_LIMIT: usize = 8192;
const TOTAL: usize = 16384;

fn stale() -> RpcError {
    rejected(
        ErrorCode::InvalidState,
        "refresh context preview",
        "context_stale",
    )
}
fn denied() -> RpcError {
    rejected(
        ErrorCode::InvalidArgument,
        "choose a permitted UTF-8 source in the launch directory",
        "context_source",
    )
}
fn limit() -> RpcError {
    rejected(
        ErrorCode::InvalidArgument,
        "context too large",
        "context_limit",
    )
}

pub(super) struct Ticket {
    rule: AutomationId,
    session: SessionId,
    revision: String,
    version: Option<u32>,
    generation: u64,
    config: u64,
    created: u64,
    id: uuid::Uuid,
    selection: Selection,
    digest: [u8; 32],
    phase: AtomicU8,
}

impl Ticket {
    pub(super) fn valid(&self, now: u64) -> bool {
        matches!(self.phase.load(Ordering::Acquire), QUEUED | SENDING)
            && self.config == AI_CONFIG_GENERATION.load(Ordering::Relaxed)
            && now.saturating_sub(self.created) < TTL
    }

    fn status(&self, now: u64) -> Response {
        if now.saturating_sub(self.created) >= TTL {
            let _ = self
                .phase
                .fetch_update(Ordering::AcqRel, Ordering::Acquire, |s| {
                    (s <= SENDING).then_some(EXPIRED)
                });
        }
        let phase = self.phase.load(Ordering::Acquire);
        Response::Status {
            status: match phase {
                READY => Status::Ready,
                QUEUED => Status::Queued,
                SENDING => Status::Sending,
                COMPLETED => Status::Completed,
                CANCELLED => Status::Cancelled,
                EXPIRED => Status::Expired,
                _ => Status::Failed,
            },
            reason_code: match phase {
                RATE_LIMITED => Some(AI_RATE_LIMITED.into()),
                AUTH_FAILED => Some(AI_AUTH.into()),
                QUOTA_EXHAUSTED => Some(AI_QUOTA.into()),
                BUDGET_EXHAUSTED => Some(AI_BUDGET.into()),
                REQUEST_REJECTED => Some(AI_REJECTED.into()),
                EMPTY_REPLY => Some(AI_EMPTY_REPLY.into()),
                MAX_TOKENS_REJECTED => Some(AI_MAX_TOKENS.into()),
                REPLY_TOO_LONG => Some(AI_REPLY_TOO_LONG.into()),
                _ => None,
            },
        }
    }

    pub(super) fn finish(&self, reason: Option<&'static str>) {
        let outcome = match reason {
            Some(AI_APPROVAL) => COMPLETED,
            Some(AI_RATE_LIMITED) => RATE_LIMITED,
            Some(AI_AUTH) => AUTH_FAILED,
            Some(AI_QUOTA) => QUOTA_EXHAUSTED,
            Some(AI_BUDGET) => BUDGET_EXHAUSTED,
            Some(AI_REJECTED) => REQUEST_REJECTED,
            Some(AI_EMPTY_REPLY) => EMPTY_REPLY,
            Some(AI_MAX_TOKENS) => MAX_TOKENS_REJECTED,
            Some(AI_REPLY_TOO_LONG) => REPLY_TOO_LONG,
            _ => FAILED,
        };
        let _ = self
            .phase
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |s| {
                matches!(s, QUEUED | SENDING).then_some(outcome)
            });
    }
    pub(super) fn cancelled(&self) -> bool {
        matches!(self.phase.load(Ordering::Acquire), CANCELLED | EXPIRED)
    }

    pub(super) fn send(
        &self,
        state: &DaemonState,
        job: &FireJob,
        endpoint: &writer::Endpoint,
        keep: &dyn Fn() -> bool,
    ) -> Result<writer::Next, writer::Failure> {
        let error = || writer::Failure::transient("preview expired or changed; review again");
        let ai = job.writer.as_ref().ok_or_else(error)?;
        let built = self
            .selection
            .build(state, &job.workload_id, &job.session_id, &ai.goal, endpoint)
            .map_err(|_| error())?;
        if self.digest != built.digest
            || self.rule != job.rule_id
            || self.version != job.config_version
            || self.generation != job.generation
            || !self.valid(state.now_ms())
            || !keep()
            || self
                .phase
                .compare_exchange(QUEUED, SENDING, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
        {
            return Err(error());
        }
        let text = writer::reviewed_chat(
            &state.providers,
            (&job.rule_id, job.correlation_id),
            endpoint,
            &built.system,
            &built.user,
            ai.policy.as_ref().and_then(|p| p.timeout_secs),
            keep,
        )?;
        if history::sensitive(&text) {
            return Err(error());
        }
        Ok(writer::Next::Instruction(text))
    }
}

struct Selection {
    output: bool,
    documents: Vec<String>,
    files: Vec<String>,
    editor: Option<EditorSnapshot>,
}

// Keep only the masked snapshot for the ticket. Never resolve its label on disk.
struct EditorSnapshot {
    label: String,
    text: String,
    masked: bool,
}

fn editor_snapshot(
    file: ContextEditorFile,
    endpoint: &writer::Endpoint,
) -> Result<EditorSnapshot, RpcError> {
    let name = file.name.trim();
    if name.is_empty()
        || name.len() > 255
        || name.starts_with('.')
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
        || !safe_text(name)
        || sensitive_name(name)
        || mask(name, endpoint) != name
    {
        return Err(denied());
    }
    if file.text.len() > FILE_LIMIT {
        return Err(limit());
    }
    if !safe_text(&file.text) {
        return Err(denied());
    }
    let text = mask(&file.text, endpoint);
    Ok(EditorSnapshot {
        label: format!("editor: {name}"),
        masked: text != file.text,
        text,
    })
}

struct Built {
    digest: [u8; 32],
    sources: Vec<ContextSource>,
    system: String,
    user: String,
    tokens: u32,
}

fn safe_path(path: &str, document: bool) -> bool {
    if document {
        return matches!(
            path,
            "README.md" | "README_KR.md" | "AGENTS.md" | "CONTRIBUTING.md" | "CHANGELOG.md"
        );
    }
    let parts: Vec<_> = path.split('/').collect();
    path.len() <= 120
        && parts.len() <= 5
        && (parts.len() == 1 || matches!(parts[0], "src" | "docs" | "tests" | "lib"))
        && parts.iter().all(|p| {
            !p.is_empty()
                && !p.starts_with('.')
                && p.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        })
        && !sensitive_name(path)
        && !safe_path(path, true)
        && !history::sensitive(path)
        && parts.last().unwrap().contains('.')
        && matches!(
            parts.last().unwrap().rsplit('.').next(),
            Some(
                "md" | "txt"
                    | "rs"
                    | "go"
                    | "ts"
                    | "tsx"
                    | "js"
                    | "jsx"
                    | "py"
                    | "css"
                    | "html"
                    | "java"
                    | "kt"
                    | "swift"
            )
        )
}

fn sensitive_name(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    // 경로 구성요소·낱말 경계로만 본다 — `keyboard.ts`·`author.rs`·`configure.ts` 같은 평범한
    // 이름은 막지 않고, `id_rsa`·`api_key.txt`·`.env`·`config.json`은 막는다.
    lower.contains(".env")
        || lower.split(['/', '.', '_', '-']).any(|word| {
            matches!(
                word,
                "secret"
                    | "secrets"
                    | "secretkey"
                    | "token"
                    | "tokens"
                    | "apikey"
                    | "apikeys"
                    | "accesskey"
                    | "passwd"
                    | "password"
                    | "credential"
                    | "credentials"
                    | "private"
                    | "privatekey"
                    | "auth"
                    | "key"
                    | "keys"
                    | "config"
            )
        })
}

// Open relative to directory descriptors. No symlink following even if a
// project replaces an intermediate directory while a preview is being built.
#[cfg(unix)]
fn open(root: &std::path::Path, path: &str) -> Result<std::fs::File, RpcError> {
    use std::os::unix::{
        fs::OpenOptionsExt,
        io::{AsRawFd, FromRawFd},
    };
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(root)
        .map_err(|_| denied())?;
    let mut parts = path.split('/').peekable();
    while let Some(part) = parts.next() {
        let name = std::ffi::CString::new(part).map_err(|_| denied())?;
        let flags = libc::O_CLOEXEC
            | libc::O_RDONLY
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | if parts.peek().is_some() {
                libc::O_DIRECTORY
            } else {
                0
            };
        // SAFETY: file and NUL-terminated name remain live through openat.
        let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(denied());
        }
        // SAFETY: successful openat transferred a fresh descriptor to us.
        file = unsafe { std::fs::File::from_raw_fd(fd) };
    }
    use std::os::unix::fs::MetadataExt;
    if file.metadata().map_err(|_| denied())?.nlink() != 1 {
        return Err(denied());
    }
    Ok(file)
}
#[cfg(windows)]
fn open(root: &std::path::Path, path: &str) -> Result<std::fs::File, RpcError> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    let mut full = root.to_owned();
    for name in path.split('/') {
        full.push(name);
        if full
            .symlink_metadata()
            .map_err(|_| denied())?
            .file_attributes()
            & 0x400
            != 0
        {
            return Err(denied());
        }
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000)
        .open(&full)
        .map_err(|_| denied())?;
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
            FILE_NAME_NORMALIZED,
        },
    };
    let handle = HANDLE(file.as_raw_handle());
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut path_buf = vec![0u16; 32768];
    // SAFETY: file owns the handle throughout both calls. Buffers are live,
    // writable, and the path API receives the full slice length.
    let len = unsafe {
        GetFileInformationByHandle(handle, &mut info).map_err(|_| denied())?;
        GetFinalPathNameByHandleW(handle, &mut path_buf, FILE_NAME_NORMALIZED) as usize
    };
    if info.nNumberOfLinks != 1
        || info.dwFileAttributes & 0x400 != 0
        || len == 0
        || len >= path_buf.len()
        || std::ffi::OsString::from_wide(&path_buf[..len]) != full
    {
        return Err(denied());
    }
    Ok(file)
}
fn read_file(root: &std::path::Path, path: &str) -> Result<String, RpcError> {
    use std::io::Read;
    let file = open(root, path)?;
    let meta = file.metadata().map_err(|_| denied())?;
    if !meta.is_file() {
        return Err(denied());
    }
    if meta.len() > FILE_LIMIT as u64 {
        return Err(limit());
    }
    let mut raw = String::new();
    file.take(FILE_LIMIT as u64 + 1)
        .read_to_string(&mut raw)
        .map_err(|_| denied())?;
    if raw.len() > FILE_LIMIT {
        return Err(limit());
    }
    if !safe_text(&raw) {
        return Err(denied());
    }
    Ok(raw)
}

fn safe_text(raw: &str) -> bool {
    !raw.chars().any(|c| {
        matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            || c.is_control() && !matches!(c, '\r' | '\n' | '\t')
    })
}

fn mask(raw: &str, endpoint: &writer::Endpoint) -> String {
    let mut clean = writer::mask_prompt(raw);
    if let Some(key) = endpoint.key.as_ref().filter(|s| !s.is_empty()) {
        clean = clean.replace(key.as_str(), "[redacted]");
    }
    // Progress indicators can repeat a short line thousands of times. Keep the
    // original line breaks and run the extra audit check once per identical run.
    let mut result = String::with_capacity(clean.len());
    let mut previous = None;
    let mut sensitive = false;
    for line in clean.split('\n') {
        if previous.is_some() {
            result.push('\n');
        }
        if previous != Some(line) {
            sensitive = history::sensitive(line);
            previous = Some(line);
        }
        result.push_str(if sensitive { "[redacted]" } else { line });
    }
    result
}

pub(super) struct OutputCache {
    key_digest: Option<[u8; 32]>,
    summary: OnceLock<OutputSummary>,
}

impl std::fmt::Debug for OutputCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OutputCache").finish_non_exhaustive()
    }
}

struct OutputSummary {
    text: String,
    masked: bool,
    truncated: bool,
}

// Capture at most CONTEXT_MAX bytes under the watch lock. Condense on the
// existing blocking worker, never on the PTY actor or under the global lock.
struct OutputSnapshot {
    cache: Arc<OutputCache>,
    raw: Option<String>,
    clipped: bool,
}

impl OutputSnapshot {
    fn capture(watch: &mut SessionWatch, endpoint: &writer::Endpoint) -> Result<Self, RpcError> {
        if watch.screen_block() == Some("secret-prompt") {
            return Err(denied());
        }
        let key_digest = endpoint
            .key
            .as_ref()
            .map(|key| Sha256::digest(key.as_bytes()).into());
        if watch
            .preview
            .as_ref()
            .is_none_or(|c| c.key_digest != key_digest)
        {
            watch.preview = Some(Arc::new(OutputCache {
                key_digest,
                summary: OnceLock::new(),
            }));
        }
        let cache = Arc::clone(watch.preview.as_ref().unwrap());
        Ok(Self {
            raw: cache
                .summary
                .get()
                .is_none()
                .then(|| watch.context().to_owned()),
            clipped: watch.context_end > watch.context().len() as u64,
            cache,
        })
    }

    fn summary(&self, endpoint: &writer::Endpoint) -> &OutputSummary {
        self.cache.summary.get_or_init(|| {
            let raw = self.raw.as_deref().expect("uncached output snapshot");
            let clean = mask(raw, endpoint);
            let text = screen_digest(&clean, 3000);
            OutputSummary {
                masked: clean != raw,
                truncated: self.clipped || text != clean,
                text,
            }
        })
    }
}

impl Selection {
    fn build(
        &self,
        state: &DaemonState,
        workload: &WorkloadId,
        session: &SessionId,
        goal: &str,
        endpoint: &writer::Endpoint,
    ) -> Result<Built, RpcError> {
        let paths = self.documents.iter().chain(&self.files);
        if paths.clone().count() + usize::from(self.editor.is_some()) > 4
            || paths.clone().collect::<HashSet<_>>().len() != paths.clone().count()
            || self.documents.iter().any(|p| !safe_path(p, true))
            || self.files.iter().any(|p| !safe_path(p, false))
            || paths
                .clone()
                .chain([&endpoint.base_url, &endpoint.model])
                .any(|s| mask(s, endpoint) != *s)
        {
            return Err(denied());
        }
        let mut sources = Vec::new();
        let mut user = format!("Goal from the user:\n{}", mask(goal, endpoint));
        let mut total = 0;
        let mut add =
            |label: &str, text: &str, masked: bool, truncated: bool| -> Result<(), RpcError> {
                total += text.len();
                if total > TOTAL {
                    return Err(limit());
                }
                sources.push(ContextSource {
                    label: label.into(),
                    bytes: text.len() as u32,
                    truncated,
                    masked,
                });
                user.push_str(&format!("\n\n--- {label} ---\n{text}"));
                Ok(())
            };
        if self.output {
            let output = {
                let mut guard = watches();
                let watch = guard
                    .as_mut()
                    .and_then(|m| m.get_mut(session))
                    .ok_or_else(stale)?;
                OutputSnapshot::capture(watch, endpoint)?
            };
            let summary = output.summary(endpoint);
            add("session", &summary.text, summary.masked, summary.truncated)?;
        }
        if let Some(editor) = &self.editor {
            add(&editor.label, &editor.text, editor.masked, false)?;
        }
        if !self.files.is_empty() || !self.documents.is_empty() {
            let entry = state.workload_entry(workload).ok_or_else(stale)?;
            let cwd = entry.lock().unwrap_or_else(|p| p.into_inner()).cwd.clone();
            let root = std::path::Path::new(&cwd);
            if !root.is_absolute() {
                return Err(denied());
            }
            let root = root.canonicalize().map_err(|_| denied())?;
            for path in paths {
                let raw = read_file(&root, path)?;
                let clean = mask(&raw, endpoint);
                add(path, &clean, clean != raw, false)?;
            }
        }
        let system = writer::reviewed_system();
        let bytes = serde_json::to_vec(&(&endpoint.base_url, &endpoint.model, &system, &user))
            .map_err(|_| limit())?;
        if bytes.len() > 28000 {
            return Err(limit());
        }
        Ok(Built {
            digest: Sha256::digest(&bytes).into(),
            tokens: (bytes.len() as u32).div_ceil(3) + 10,
            sources,
            system,
            user,
        })
    }
}

fn eligible<'a>(
    e: &'a Engine,
    id: &AutomationId,
    revision: &str,
    sid: &SessionId,
) -> Result<(&'a RuleRt, &'a TargetRt), RpcError> {
    if e.paused
        || e.publishing.as_ref() == Some(id)
        || e.editing_fields.as_ref() == Some(id)
        || e.routes
            .get(id)
            .is_some_and(|r| r.selected(sid) && !r.running())
    {
        return Err(stale());
    }
    check_fire_revision(e.rule_revisions.get(id).map(String::as_str), Some(revision))?;
    let rt = e
        .rules
        .iter()
        .find(|rt| &rt.rule.rule_id == id)
        .ok_or_else(stale)?;
    let t = rt
        .targets
        .iter()
        .find(|t| &t.session_id == sid)
        .ok_or_else(stale)?;
    if rt.rule.spec.trigger != AutomationTrigger::ManualContext
        || rt.rule.spec.protected != Some(true)
        || rt.rule.status != AutomationStatus::Active
        || end_time_reached(&rt.rule.spec, wall_now_ms())
        || t.in_flight()
        || t.fire_now
        || t.handoff_claimed
        || t.pending.is_some()
        || t.partial.is_some()
        || matches!(
            t.phase,
            AutomationTargetPhase::Done | AutomationTargetPhase::Paused
        )
    {
        return Err(stale());
    }
    Ok((rt, t))
}

fn version(e: &Engine, id: &AutomationId, sid: &SessionId) -> Option<u32> {
    e.routes.get(id).map(|r| r.version(Some(sid)))
}

// The bridge can deliver A after B, and file reads can finish in reverse order.
// Keep only the latest start per window and target, including cancelled previews.
#[derive(Default)]
pub(super) struct PreviewOrders(Vec<PreviewStart>);

struct PreviewStart {
    rule: AutomationId,
    session: SessionId,
    order: Option<(uuid::Uuid, u32)>,
    generation: u64,
    at: u64,
}

impl PreviewOrders {
    fn begin(
        &mut self,
        rule: &AutomationId,
        session: &SessionId,
        order: Option<(uuid::Uuid, u32)>,
        now: u64,
    ) -> Result<u64, RpcError> {
        self.0.retain(|p| now.saturating_sub(p.at) < TTL * 2);
        if let Some(index) = self.0.iter().position(|p| {
            &p.rule == rule && &p.session == session && p.order.map(|v| v.0) == order.map(|v| v.0)
        }) {
            if let (Some((_, old)), Some((_, new))) = (self.0[index].order, order) {
                if new <= old {
                    return Err(stale());
                }
            }
            self.0.remove(index);
        } else if self.0.len() >= 256 {
            return Err(RpcError::new(ErrorCode::Busy, "preview capacity reached"));
        }
        let generation = next_generation();
        self.0.push(PreviewStart {
            rule: rule.clone(),
            session: session.clone(),
            order,
            generation,
            at: now,
        });
        Ok(generation)
    }

    fn current(&self, rule: &AutomationId, session: &SessionId, generation: u64) -> bool {
        self.0
            .iter()
            .rev()
            .find(|p| &p.rule == rule && &p.session == session)
            .is_some_and(|p| p.generation == generation)
    }
}

pub(crate) fn request(state: &Arc<DaemonState>, req: Request) -> Result<Response, RpcError> {
    ensure_loaded(state)?;
    let now = state.now_ms();
    match req {
        Request::Preview {
            rule_id,
            revision,
            session_id,
            request_order,
            output,
            documents,
            files,
            editor,
            input_rate,
            output_rate,
        } => {
            if ![input_rate, output_rate]
                .iter()
                .all(|v| (0.0..=10000.0).contains(v))
            {
                return Err(invalid("invalid rate"));
            }
            let config = AI_CONFIG_GENERATION.load(Ordering::Relaxed);
            let (generation, route_version, writer, started) = {
                let mut g = engine();
                let e = g.as_mut().ok_or_else(stale)?;
                let (rt, t) = eligible(e, &rule_id, &revision, &session_id)?;
                let writer = match e.routes.get(&rule_id).filter(|r| r.selected(&session_id)) {
                    Some(route) => route.candidate(&rt.rule).ok_or_else(stale)?.spec.writer,
                    None => rt.rule.spec.writer.clone(),
                };
                (
                    t.generation,
                    version(e, &rule_id, &session_id),
                    writer.ok_or_else(stale)?,
                    e.preview_orders
                        .begin(&rule_id, &session_id, request_order, now)?,
                )
            };
            let live = live_terminals(state)
                .into_iter()
                .find(|l| l.session_id == session_id)
                .ok_or_else(stale)?;
            let endpoint = writer::endpoint_for(state, writer.policy.as_ref())
                .ok()
                .flatten()
                .ok_or_else(stale)?;
            let selection = Selection {
                output,
                documents,
                files,
                editor: editor
                    .map(|file| editor_snapshot(file, &endpoint))
                    .transpose()?,
            };
            let built = selection.build(
                state,
                &live.workload_id,
                &session_id,
                &writer.goal,
                &endpoint,
            )?;
            let mut g = engine();
            let e = g.as_mut().ok_or_else(stale)?;
            if !e.preview_orders.current(&rule_id, &session_id, started)
                || eligible(e, &rule_id, &revision, &session_id)?.1.generation != generation
                || version(e, &rule_id, &session_id) != route_version
                || config != AI_CONFIG_GENERATION.load(Ordering::Relaxed)
                || state.now_ms().saturating_sub(now) >= TTL
            {
                return Err(stale());
            }
            e.previews
                .retain(|_, t| now.saturating_sub(t.created) < TTL * 2);
            if e.previews.len() >= 256 {
                return Err(RpcError::new(ErrorCode::Busy, "preview capacity reached"));
            }
            for old in e
                .previews
                .values()
                .filter(|t| t.rule == rule_id && t.session == session_id)
            {
                let _ =
                    old.phase
                        .compare_exchange(READY, EXPIRED, Ordering::AcqRel, Ordering::Acquire);
            }
            let id = uuid::Uuid::new_v4();
            e.previews.insert(
                id.to_string(),
                Arc::new(Ticket {
                    rule: rule_id,
                    session: session_id,
                    revision,
                    generation,
                    version: route_version,
                    config,
                    created: now,
                    id,
                    selection,
                    digest: built.digest,
                    phase: AtomicU8::new(READY),
                }),
            );
            let output_tokens = 512;
            Ok(Response::Preview {
                ticket: id.to_string(),
                provider: endpoint.base_url,
                model: endpoint.model,
                sources: built.sources,
                system: built.system,
                user: built.user,
                input_tokens: built.tokens,
                output_tokens,
                cost_usd: (built.tokens as f64 * input_rate + output_tokens as f64 * output_rate)
                    / 1e6,
                expires_in_seconds: (TTL / 1000) as u32,
            })
        }
        _ => {
            let key = match &req {
                Request::Approve { ticket }
                | Request::Cancel { ticket }
                | Request::Status { ticket } => ticket,
                _ => unreachable!(),
            };
            let mut g = engine();
            let e = g.as_mut().ok_or_else(stale)?;
            let p = e.previews.get(key).cloned().ok_or_else(stale)?;
            let status = p.status(now);
            if matches!(req, Request::Cancel { .. }) {
                let _ = p
                    .phase
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, |s| {
                        (s <= SENDING).then_some(CANCELLED)
                    });
                if let Some(t) = e
                    .rules
                    .iter_mut()
                    .find(|r| r.rule.rule_id == p.rule)
                    .and_then(|r| {
                        r.targets.iter_mut().find(|t| {
                            t.session_id == p.session
                                && t.context.as_ref().is_some_and(|v| v.id == p.id)
                        })
                    })
                {
                    t.context = None;
                    t.fire_now = false;
                }
            } else if matches!(req, Request::Approve { .. })
                && p.phase.load(Ordering::Acquire) == READY
            {
                let (_, t) = eligible(e, &p.rule, &p.revision, &p.session)?;
                if t.generation != p.generation
                    || version(e, &p.rule, &p.session) != p.version
                    || p.config != AI_CONFIG_GENERATION.load(Ordering::Relaxed)
                {
                    return Err(stale());
                }
                let t = e
                    .rules
                    .iter_mut()
                    .find(|r| r.rule.rule_id == p.rule)
                    .and_then(|r| r.targets.iter_mut().find(|t| t.session_id == p.session))
                    .ok_or_else(stale)?;
                p.phase.store(QUEUED, Ordering::Release);
                t.context = Some(p.clone());
                t.fire_now = true;
            } else {
                return Ok(status);
            }
            Ok(p.status(now))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_or_duplicate_preview_cannot_replace_the_newest_ticket() {
        let mut orders = PreviewOrders::default();
        let rule = AutomationId::generate();
        let session = SessionId::generate();
        let other = SessionId::generate();
        let window = uuid::Uuid::new_v4();
        let a = orders.begin(&rule, &session, Some((window, 1)), 0).unwrap();
        let b = orders.begin(&rule, &session, Some((window, 3)), 0).unwrap();
        assert!(!orders.current(&rule, &session, a));
        for seq in [2, 3] {
            assert!(orders
                .begin(&rule, &session, Some((window, seq)), 1)
                .is_err());
        }
        let separate = orders.begin(&rule, &other, Some((window, 1)), 1).unwrap();
        assert!(orders.current(&rule, &session, b));
        let legacy = orders.begin(&rule, &session, None, 2).unwrap();
        assert!(!orders.current(&rule, &session, b));
        assert!(orders.begin(&rule, &session, Some((window, 1)), 3).is_err());
        assert!(orders.current(&rule, &session, legacy));
        assert!(orders.current(&rule, &other, separate));
    }

    #[test]
    fn failed_preview_status_preserves_the_safe_cause() {
        for reason in [AI_REJECTED, AI_MAX_TOKENS, AI_EMPTY_REPLY] {
            let ticket = Ticket {
                rule: AutomationId::generate(),
                session: SessionId::generate(),
                revision: String::new(),
                version: None,
                generation: 0,
                config: 0,
                created: 0,
                id: uuid::Uuid::new_v4(),
                selection: Selection {
                    output: false,
                    documents: vec![],
                    files: vec![],
                    editor: None,
                },
                digest: [0; 32],
                phase: AtomicU8::new(QUEUED),
            };
            ticket.finish(Some(reason));
            assert!(matches!(
                ticket.status(0),
                Response::Status {
                    status: Status::Failed,
                    reason_code: Some(code),
                } if code == reason
            ));
        }
    }

    #[test]
    fn large_scrollback_shares_only_the_current_masked_summary() {
        let mut watch = SessionWatch::new(WorkloadId::generate());
        let mut endpoint = writer::Endpoint {
            base_url: "http://localhost".into(),
            model: "local".into(),
            key: None,
        };
        watch.on_output(1, b"OLD_HEADER\n");
        let block = "build progress 1234\n".repeat(512);
        for _ in 0..110 {
            watch.on_output(2, block.as_bytes());
        }
        watch.on_output(2, "API_KEY=do-not-copy\n최신 결과 marker\n".as_bytes());
        let first = OutputSnapshot::capture(&mut watch, &endpoint).unwrap();
        assert!(first.raw.as_ref().unwrap().len() <= screen::CONTEXT_MAX);
        let summary = first.summary(&endpoint);
        assert!(summary.masked && summary.truncated);
        assert!(!summary.text.contains("OLD_HEADER") && !summary.text.contains("do-not-copy"));
        assert!(summary.text.contains("최신 결과 marker"));
        let hit = OutputSnapshot::capture(&mut watch, &endpoint).unwrap();
        assert!(hit.raw.is_none());
        assert!(std::ptr::eq(summary, hit.summary(&endpoint)));

        endpoint.key = Some("marker".to_owned().into());
        let rotated = OutputSnapshot::capture(&mut watch, &endpoint).unwrap();
        assert!(!rotated.summary(&endpoint).text.contains("marker"));
        // No clock advance: two distinct writes must not share a cache entry.
        watch.on_output(2, b"before\n");
        let late = OutputSnapshot::capture(&mut watch, &endpoint).unwrap();
        watch.on_output(2, b"after\n");
        let current = OutputSnapshot::capture(&mut watch, &endpoint).unwrap();
        assert!(current.summary(&endpoint).text.ends_with("after"));
        assert!(!late.summary(&endpoint).text.contains("after"));
        let hit = OutputSnapshot::capture(&mut watch, &endpoint).unwrap();
        assert!(std::ptr::eq(
            hit.summary(&endpoint),
            current.summary(&endpoint)
        ));
        watch.on_output(2, b"Password:");
        assert!(OutputSnapshot::capture(&mut watch, &endpoint).is_err());
    }

    #[test]
    fn masking_covers_configured_keys_and_obfuscated_names() {
        let endpoint = writer::Endpoint {
            base_url: "https://example.org/v1".into(),
            model: "fixture".into(),
            key: Some("literal-private-value".to_owned().into()),
        };
        let text = mask(
            "ok\nliteral-private-value\ntok\u{200b}en=hidden-value\nBearer never-copy\nend",
            &endpoint,
        );
        assert!(text.starts_with("ok\n") && text.ends_with("\nend"));
        assert_eq!(
            mask("client -p Private123", &endpoint),
            "client -p [redacted]"
        );
        for secret in ["literal-private-value", "hidden-value", "never-copy"] {
            assert!(!text.contains(secret));
        }
    }

    #[test]
    fn documents_and_code_are_disjoint_and_traversal_is_rejected() {
        assert!(safe_path("README.md", true));
        assert!(safe_path("src/view/page.tsx", false));
        for bad in [
            "../notes.md",
            "/file.txt",
            "src/../../a.txt",
            "README.md",
            "src/.env",
            "src/private.txt",
            "docs\\a.md",
            "config.ts",
            "foo.pem",
            "src//a.rs",
            "src/.git/a.rs",
            "md",
        ] {
            assert!(!safe_path(bad, false), "{bad}");
        }
        assert!(!safe_path("src/page.ts", true));
    }

    #[test]
    fn plain_file_names_are_not_treated_as_secrets() {
        for plain in [
            "src/keyboard.ts",
            "src/author.rs",
            "src/monkey.ts",
            "src/configure.ts",
            "src/tokenizer.ts",
        ] {
            assert!(safe_path(plain, false), "{plain}");
        }
        for secret in [
            "src/api_key.txt",
            "src/secrets.json",
            "src/credentials.json",
            "src/auth.json",
            "src/private.txt",
            "config.ts",
        ] {
            assert!(!safe_path(secret, false), "{secret}");
        }
    }
    #[test]
    fn files_are_bounded_and_not_links() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("ok.txt");
        std::fs::write(&file, "ok").unwrap();
        assert_eq!(read_file(root.path(), "ok.txt").unwrap(), "ok");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.path(), root.path().join("docs")).unwrap();
            assert!(read_file(root.path(), "docs/ok.txt").is_err());
            std::fs::hard_link(&file, root.path().join("copy.txt")).unwrap();
            assert!(read_file(root.path(), "copy.txt").is_err());
            std::fs::remove_file(root.path().join("copy.txt")).unwrap();
        }
        for bad in [vec![b'a'; 8193], vec![0], vec![255]] {
            std::fs::write(&file, bad).unwrap();
            assert!(read_file(root.path(), "ok.txt").is_err());
        }
    }
}
