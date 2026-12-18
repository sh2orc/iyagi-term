//! Git supplies all candidates. FULL ACCESS permits the writer to
//! select evidenced paths from a local snapshot. Diffs never enter prompts.
mod repository;

use super::{engine, ensure_loaded, history, rejected, DaemonState, Engine, ErrorCode, RpcError};
use repository::Baseline;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use term_contracts::automation::{
    AutomationCommitAction as Action, AutomationCommitProposal as Proposal,
    AutomationCommitRequest as Request, AutomationCommitResult as Response,
};
use uuid::Uuid;

const TTL: Duration = Duration::from_secs(120);
const MAX_FILES: usize = 24;
type Files = Vec<(String, String)>;

#[derive(Clone, Default)]
pub(crate) struct Progress {
    base: Option<Arc<Baseline>>,
    pending: Option<Arc<Candidate>>,
    // Leftovers are excluded from the next snapshot without exposing a review ticket.
    skipped: Option<Arc<Candidate>>,
    pub(crate) last_commit: Option<String>,
    pub(crate) last_by_ai: bool,
    pub(crate) index_warning: bool,
    // The last delegated attempt was refused because a path mixes in changes
    // from outside this milestone.
    pub(crate) mixed_blocked: bool,
}

struct Candidate {
    proposal: Proposal,
    base: Arc<Baseline>,
    paths: Vec<String>,
    ticket: Mutex<Option<Ticket>>,
    busy: AtomicBool,
}

impl Candidate {
    fn new(base: Arc<Baseline>, paths: Vec<String>, message: String) -> Option<Arc<Self>> {
        if paths.is_empty() {
            return None;
        }
        Some(Arc::new(Self {
            proposal: Proposal {
                id: Uuid::new_v4().to_string(),
                message,
                count: paths.len() as u32,
            },
            base,
            paths,
            ticket: Mutex::new(None),
            busy: AtomicBool::new(false),
        }))
    }

    // This list is fixed at the milestone. Paging never scans the repository
    // or reads file contents, and never grants approval for a path.
    fn page(&self, offset: usize) -> Result<Response, RpcError> {
        if offset >= self.paths.len() {
            return Err(stale());
        }
        let end = (offset + MAX_FILES).min(self.paths.len());
        let response = Response::Files {
            repo: self.base.root.to_string_lossy().into_owned(),
            branch: self.base.branch.clone(),
            head: self.base.head.clone(),
            offset: offset as u32,
            total: self.proposal.count,
            max_files: MAX_FILES as u32,
            paths: self.paths[offset..end].to_vec(),
        };
        if super::json_len(&response) > super::LIST_FRAME_BUDGET {
            return Err(issue("commit_limit"));
        }
        Ok(response)
    }

    fn scope<'a>(&'a self, selected: Option<&'a [String]>) -> Result<&'a [String], RpcError> {
        let paths = selected.unwrap_or(&self.paths);
        if paths.len() > MAX_FILES {
            return Err(issue("commit_limit"));
        }
        if paths.is_empty()
            || paths.iter().enumerate().any(|(i, path)| {
                paths[..i].contains(path) || self.paths.binary_search(path).is_err()
            })
        {
            return Err(stale());
        }
        Ok(paths)
    }
}

struct Ticket {
    id: String,
    head: String,
    by_ai: bool,
    created: Instant,
    hashes: BTreeMap<String, [u8; 32]>,
    excluded: Vec<String>,
}

// Exists for one model call only. Never reuse a desktop review ticket or let
// the model introduce a path that wasn't already changed when it was called.
pub(super) struct Snapshot {
    base: Arc<Baseline>,
    ticket: Ticket,
}

fn mentions_path(text: &str, path: &str) -> bool {
    let boundary = |c: char| c.is_whitespace() || "`'\"[](),;:|".contains(c);
    text.match_indices(path).any(|(start, _)| {
        text[..start].chars().next_back().is_none_or(boundary)
            && text[start + path.len()..]
                .chars()
                .next()
                .is_none_or(boundary)
    })
}

pub(super) fn evidenced_paths(value: &serde_json::Value, fresh: &str) -> Vec<String> {
    let Some(items) = value.as_array().filter(|items| items.len() <= MAX_FILES) else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    for item in items {
        let Some(path) = item.as_str() else {
            return Vec::new();
        };
        if !repository::safe_path(path)
            || !mentions_path(fresh, path)
            || paths.iter().any(|seen| seen == path)
        {
            return Vec::new();
        }
        paths.push(path.to_owned());
    }
    paths
}

impl Ticket {
    fn new(files: &Files, head: String) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            head,
            by_ai: false,
            created: Instant::now(),
            excluded: Vec::new(),
            hashes: files
                .iter()
                .map(|(path, patch)| (path.clone(), Sha256::digest(patch.as_bytes()).into()))
                .collect(),
        }
    }

    fn accepts(&self, id: &str, paths: &[String]) -> bool {
        self.id == id
            && self.created.elapsed() < TTL
            && !paths.is_empty()
            && paths.len() <= self.hashes.len()
            && paths
                .iter()
                .enumerate()
                .all(|(i, p)| self.hashes.contains_key(p) && !paths[..i].contains(p))
    }
}

fn unsafe_char(c: char) -> bool {
    c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

pub(crate) fn valid_message(message: &str) -> bool {
    !message.trim().is_empty()
        && message.chars().count() <= 160
        && !message.contains(unsafe_char)
        && !message.contains("[redacted")
        && !history::sensitive(message)
}

// Reject explicit write instructions returned in the model's next-step field.
// This is a guard on generated instructions, not a sandbox for the CLI.
pub(super) fn git_write(text: &str) -> bool {
    static WRITE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    WRITE.get_or_init(|| regex::Regex::new(
        r"(?i)(?:\bgit(?:\.exe)?\s+[^\n;&|]*?\b(?:add|stage|commit|push|merge|rebase|reset|update-ref|commit-tree)\b|(?:^|[.!?]\s+)(?:please\s+)?(?:stage|commit|push)\b|커밋(?:해|하|을\s*진행|해줘|하세요|한다|하고|합니다))",
    ).expect("valid Git directive pattern")).is_match(text)
}

impl Progress {
    pub(super) fn busy(&self) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|p| p.busy.load(Ordering::Acquire))
    }

    pub(crate) fn proposal(&self) -> Option<Proposal> {
        self.pending.as_ref().map(|p| p.proposal.clone())
    }

    pub(crate) fn skipped(&self) -> bool {
        self.skipped.is_some() && !self.mixed_blocked
    }

    pub(super) fn invalidate_preview(&self) {
        if let Some(candidate) = &self.pending {
            *candidate.ticket.lock().unwrap_or_else(|p| p.into_inner()) = None;
        }
    }

    // Err: this milestone cannot be bound to an approval at all, because an
    // overlapping commit or a moved state already changed what it would commit.
    pub(super) fn snapshot(&self, pid: u32, screen: &str) -> Result<Snapshot, RpcError> {
        if self.index_warning || self.base.is_none() {
            return Err(stale());
        }
        let cwd = term_platform::proc_scan::process_cwd(pid).ok_or_else(stale)?;
        let current = Baseline::capture(std::path::Path::new(&cwd)).ok_or_else(stale)?;
        self.snapshot_at(&current, screen)
    }

    fn snapshot_at(&self, current: &Baseline, screen: &str) -> Result<Snapshot, RpcError> {
        let base = self.base.as_ref().ok_or_else(stale)?;
        if base.root != current.root || base.branch != current.branch {
            return Err(stale());
        }
        // Don't re-approve an earlier change on the next milestone.
        let excluded = self.pending.as_ref().or(self.skipped.as_ref());
        let paths: Vec<_> = base
            .candidates(current)
            .into_iter()
            .filter(|p| excluded.is_none_or(|c| c.paths.binary_search(p).is_err()))
            .collect();
        if paths.is_empty() || paths.len() > MAX_FILES {
            return Err(issue("commit_limit"));
        }
        let paths: Vec<_> = paths
            .into_iter()
            .filter(|p| mentions_path(screen, p))
            .collect();
        if paths.is_empty() {
            return Err(stale());
        }
        // The same preview checks ancestry and rejects overlapping changes.
        let files = base.preview_at(current, &paths)?;
        if files.is_empty() {
            return Err(stale());
        }
        let mut ticket = Ticket::new(&files, current.head.clone());
        ticket.by_ai = true;
        Ok(Snapshot {
            base: Arc::clone(base),
            ticket,
        })
    }

    // One attempt per fresh milestone. A refused or partial commit never
    // turns into a request for a human decision under FULL ACCESS.
    fn finish_delegation(
        &mut self,
        snapshot: Option<Snapshot>,
        mixed: bool,
        paths: &[String],
        authorized: impl Fn() -> bool,
    ) -> bool {
        if self.pending.is_none() {
            return false;
        }
        let published = match snapshot {
            Some(snapshot) if !paths.is_empty() => self.delegate(snapshot, paths, authorized),
            _ => {
                self.mixed_blocked = mixed;
                false
            }
        };
        self.skipped = self.pending.take();
        published
    }

    fn delegate(
        &mut self,
        snapshot: Snapshot,
        paths: &[String],
        authorized: impl Fn() -> bool,
    ) -> bool {
        let Some(candidate) = self.pending.as_ref() else {
            return false;
        };
        let ticket = snapshot.ticket;
        if !Arc::ptr_eq(&candidate.base, &snapshot.base)
            || self.index_warning
            || !valid_message(&candidate.proposal.message)
        {
            return false;
        }
        // A path outside this milestone's candidates or its bound snapshot was
        // never this rule's own work to commit.
        let foreign = candidate.scope(Some(paths)).is_err()
            || paths.iter().any(|p| !ticket.hashes.contains_key(p));
        let result = if foreign || !ticket.accepts(&ticket.id, paths) || !authorized() {
            Err(stale())
        } else {
            candidate
                .base
                .commit(paths, &ticket, &candidate.proposal.message, || {
                    authorized().then_some(()).ok_or_else(stale)
                })
        };
        match result {
            Ok(result) => {
                *self = Self::published(candidate, &result, paths, &ticket);
                true
            }
            Err(error) => {
                self.mixed_blocked = foreign || is_mixed(&error);
                false
            }
        }
    }

    // Run on the writer worker only at baseline and at evidenced milestones.
    // Never infer ownership of paths already dirty before the first delivery.
    pub(super) fn observe(&mut self, pid: u32, message: Option<String>) {
        if self.base.is_some() && message.is_none() {
            return;
        }
        let Some(current) = term_platform::proc_scan::process_cwd(pid)
            .and_then(|cwd| Baseline::capture(std::path::Path::new(&cwd)))
        else {
            return;
        };
        let Some(base) = self.base.as_ref().filter(|b| b.can_follow(&current)) else {
            self.base = Some(Arc::new(current));
            self.pending = None;
            self.skipped = None;
            self.last_commit = None;
            self.last_by_ai = false;
            self.index_warning = false;
            self.mixed_blocked = false;
            return;
        };
        let Some(message) = message else { return };
        let paths = base.candidates(&current);
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.proposal.message == message && p.paths == paths)
        {
            // A repeated milestone should not close a review in progress.
            // Approval still rechecks every selected diff against the ticket.
            return;
        }
        self.pending = Candidate::new(Arc::clone(base), paths, message);
        self.mixed_blocked = false;
    }

    fn published(
        candidate: &Candidate,
        result: &repository::Published,
        selected: &[String],
        reviewed: &Ticket,
    ) -> Self {
        let mut base = candidate.base.as_ref().clone();
        base.head = result.oid.clone();
        let base = Arc::new(base);
        let mut progress = Self {
            base: Some(Arc::clone(&base)),
            last_commit: Some(result.oid.clone()),
            last_by_ai: reviewed.by_ai,
            index_warning: result.index_error.is_some(),
            mixed_blocked: false,
            pending: None,
            skipped: None,
        };
        if progress.index_warning {
            return progress;
        }
        // Keep only paths from this proposal, never newly discovered files.
        // A different commit needs a fresh preview and a new subject.
        let remaining = candidate
            .paths
            .iter()
            .filter(|p| !selected.contains(p) && !reviewed.excluded.contains(p))
            .cloned()
            .collect();
        // An unrelated commit may have advanced HEAD only for the reviewed
        // subset. Retain the old comparison point for unreviewed siblings.
        let reference = if reviewed.head == candidate.base.head {
            base
        } else {
            Arc::clone(&candidate.base)
        };
        progress.pending = Candidate::new(reference, remaining, String::new());
        progress
    }
}

fn issue(reason: &'static str) -> RpcError {
    rejected(
        ErrorCode::InvalidState,
        "local commit review unavailable",
        reason,
    )
}

fn stale() -> RpcError {
    issue("commit_stale")
}

// A path holds changes from another terminal, commit or session.
pub(super) fn is_mixed(error: &RpcError) -> bool {
    let reason = error
        .details
        .as_ref()
        .and_then(|d| d.get("reason_code"))
        .and_then(serde_json::Value::as_str);
    matches!(reason, Some("commit_overlap" | "commit_mixed"))
}

fn active_target<'a>(e: &'a mut Engine, job: &super::FireJob) -> Option<&'a mut super::TargetRt> {
    e.rules
        .iter_mut()
        .find(|r| r.rule.rule_id == job.rule_id)?
        .targets
        .iter_mut()
        .find(|t| t.session_id == job.session_id && t.generation == job.generation)
}

// Called synchronously on the job owner, never by a detached model worker.
pub(super) fn apply_delegation(
    state: &DaemonState,
    job: &super::FireJob,
    ai: &super::WriterJob,
    snapshot: Option<Snapshot>,
    mixed: bool,
    report: &mut super::writer::Report,
) {
    let paths = std::mem::take(&mut report.approved_paths);
    if !job.full_access || !job.submit || !ai.suggest_commits || ai.context.is_some() {
        return;
    }
    let authorized = || {
        if ai.request.input_changed()
            || ai.request.output_changed()
            || super::session_moved_since(&job.session_id, job.decided_at)
            || !super::agent_still_running(state, job)
        {
            return false;
        }
        engine().as_mut().is_some_and(|e| {
            e.wants_fire(job, state.now_ms(), super::wall_now_ms())
                && active_target(e, job).is_some_and(|t| {
                    !t.handoff_claimed && t.report.is_some() && t.ai_sent.len() == ai.sent.len()
                })
        })
    };
    if report
        .commits
        .finish_delegation(snapshot, mixed, &paths, authorized)
    {
        // A later failure sending the next PTY input cannot undo a published
        // commit. Keep its receipt independently of the delivery result.
        if let Some(previous) = engine()
            .as_mut()
            .and_then(|e| active_target(e, job))
            .and_then(|t| t.report.as_mut())
        {
            previous.commits = report.commits.clone();
        }
    }
}

fn lookup<'a>(e: &'a mut Engine, req: &Request) -> Result<&'a mut Progress, RpcError> {
    let rt = e
        .rules
        .iter_mut()
        .find(|r| r.rule.rule_id == req.rule_id)
        .ok_or_else(stale)?;
    let target = rt
        .targets
        .iter_mut()
        .find(|t| t.session_id == req.session_id)
        .ok_or_else(stale)?;
    if target.in_flight() || target.handoff_claimed {
        return Err(issue("commit_busy"));
    }
    let progress = &mut target.report.as_mut().ok_or_else(stale)?.commits;
    if progress
        .pending
        .as_ref()
        .is_none_or(|p| p.proposal.id != req.proposal_id)
    {
        return Err(stale());
    }
    Ok(progress)
}

struct Busy(Arc<Candidate>);

impl Drop for Busy {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::Release);
    }
}

pub(crate) fn request(state: &Arc<DaemonState>, req: Request) -> Result<Response, RpcError> {
    ensure_loaded(state)?;
    let guard = {
        let mut g = engine();
        let progress = lookup(g.as_mut().ok_or_else(stale)?, &req)?;
        let candidate = progress.pending.clone().ok_or_else(stale)?;
        if candidate.busy.swap(true, Ordering::AcqRel) {
            return Err(issue("commit_busy"));
        }
        let guard = Busy(candidate);
        if matches!(req.action, Action::Dismiss) {
            progress.pending = None;
            progress.mixed_blocked = false;
            return Ok(Response::Dismissed);
        }
        if matches!(req.action, Action::Preview { .. }) {
            progress.invalidate_preview();
        }
        guard
    };
    let candidate = &guard.0;
    let still_current = || {
        let mut g = engine();
        lookup(g.as_mut().ok_or_else(stale)?, &req).map(|_| ())
    };
    // No engine lock across Git, disk I/O or hashing.
    match &req.action {
        Action::Files { offset } => candidate.page(*offset as usize),
        Action::Preview { paths } => {
            let paths = candidate.scope(paths.as_deref())?;
            let (files, head) = candidate.base.preview(paths)?;
            if files.is_empty() {
                return Err(issue("commit_empty"));
            }
            still_current()?;
            let mut ticket = Ticket::new(&files, head);
            ticket.excluded = paths
                .iter()
                .filter(|path| !ticket.hashes.contains_key(*path))
                .cloned()
                .collect();
            let response = Response::Preview {
                ticket: ticket.id.clone(),
                repo: candidate.base.root.to_string_lossy().into_owned(),
                branch: candidate.base.branch.clone(),
                head: ticket.head.clone(),
                excluded: ticket.excluded.len() as u32,
                files,
            };
            // Include JSON escaping and leave room for the RPC envelope.
            if super::json_len(&response) > super::LIST_FRAME_BUDGET {
                return Err(issue("commit_limit"));
            }
            *candidate.ticket.lock().unwrap_or_else(|p| p.into_inner()) = Some(ticket);
            Ok(response)
        }
        Action::Approve {
            ticket,
            paths,
            message,
        } => {
            let mut slot = candidate.ticket.lock().unwrap_or_else(|p| p.into_inner());
            if !slot.as_ref().is_some_and(|t| t.accepts(ticket, paths)) {
                return Err(stale());
            }
            if !valid_message(message) {
                return Err(issue("commit_message"));
            }
            let reviewed = slot.take().ok_or_else(stale)?;
            drop(slot);
            let result = candidate
                .base
                .commit(paths, &reviewed, message.trim(), still_current)?;
            let next = Progress::published(candidate, &result, paths, &reviewed);
            let mut g = engine();
            if let Some(p) = g.as_mut().and_then(|e| lookup(e, &req).ok()) {
                *p = next;
            }
            if let Some(error) = result.index_error {
                return Err(error);
            }
            Ok(Response::Committed { oid: result.oid })
        }
        Action::Dismiss => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_requires_an_unexpired_preview_and_exact_unique_paths() {
        let mut ticket = Ticket::new(&vec![("src/a.rs".into(), "+a".into())], "a".repeat(40));
        let selection = ["src/a.rs".into()];
        assert!(ticket.accepts(&ticket.id, &selection));
        assert!(!ticket.accepts("other", &selection));
        assert!(!ticket.accepts(&ticket.id, &[]));
        assert!(!ticket.accepts(&ticket.id, &["src/a.rs".into(), "src/a.rs".into()]));
        assert!(!ticket.accepts(&ticket.id, &["src/b.rs".into()]));
        ticket.created -= TTL;
        assert!(!ticket.accepts(&ticket.id, &selection));
    }

    #[test]
    fn delegated_paths_require_an_explicit_exact_list_in_fresh_output() {
        use serde_json::json;
        let log = "Changed `src/app.ts` and 'test data.csv'\nignored: .env\n";
        assert_eq!(
            evidenced_paths(&json!(["src/app.ts", "test data.csv"]), log),
            ["src/app.ts", "test data.csv"]
        );
        for invalid in [
            json!(true),
            json!("src/app.ts"),
            json!(["app.ts"]),
            json!(["src/app"]),
            json!(["src/app.ts", "src/missing.ts"]),
            json!(["src/app.ts", "src/app.ts"]),
            json!([".env"]),
            json!(["src/app.ts", 2]),
        ] {
            assert!(evidenced_paths(&invalid, log).is_empty());
        }
    }

    #[test]
    fn a_subject_is_one_line_of_plain_text_and_git_writes_are_not_next_steps() {
        assert!(valid_message("fix(parser): skip blank records"));
        assert!(!valid_message("fix parser\ngit push"));
        assert!(!valid_message("API_KEY=abcdefghijk"));
        assert!(!valid_message("   "));
        assert!(git_write("git -C repo commit -m done"));
        assert!(git_write("변경한 파일만 커밋해 주세요."));
        assert!(!git_write("Inspect git status and report missing files"));
    }
}
