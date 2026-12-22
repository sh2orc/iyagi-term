//! Terminal edit leases. The board mutex protects one entire patch, including moves.
//! Resolve paths outside the mutex. Never forward file contents to the daemon.
use super::{clean, methods, text_param, tool_paths, Board, Member, FILES_MAX, PATH_MAX};
use crate::state::DaemonState;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};
use term_contracts::ids::SessionId;

const LEASE: Duration = Duration::from_secs(15 * 60);
pub(super) const BATCH_MAX: usize = 256;

struct Claim {
    owner: SessionId,
    at: Instant,
    warned: Option<(SessionId, Instant)>,
}

#[derive(Debug)]
enum Conflict {
    Full,
    Busy {
        owner: SessionId,
        path: String,
        announce: bool,
    },
}

#[derive(Default)]
pub(super) struct Claims(HashMap<PathBuf, Claim>);

impl Claims {
    pub(super) fn retain_live(&mut self, snapshot: Instant, alive: &dyn Fn(&SessionId) -> bool) {
        // A new terminal can claim a path while another RPC is assembling its member list.
        self.0.retain(|_, c| {
            c.at >= snapshot || (snapshot.duration_since(c.at) < LEASE && alive(&c.owner))
        });
    }

    fn acquire(
        &mut self,
        who: &SessionId,
        paths: BTreeSet<PathBuf>,
        now: Instant,
    ) -> Result<(), Conflict> {
        self.0
            .retain(|_, c| now.saturating_duration_since(c.at) < LEASE);
        let mut added = 0;
        for path in &paths {
            match self.0.get_mut(path) {
                Some(c) if &c.owner != who => {
                    let announce = !c.warned.as_ref().is_some_and(|(id, at)| {
                        id == who && now.saturating_duration_since(*at) < Duration::from_secs(30)
                    });
                    if announce {
                        c.warned = Some((who.clone(), now));
                    }
                    return Err(Conflict::Busy {
                        owner: c.owner.clone(),
                        path: clean(&path.to_string_lossy(), PATH_MAX),
                        announce,
                    });
                }
                None => added += 1,
                _ => {}
            }
        }
        if self.0.len() + added > FILES_MAX {
            return Err(Conflict::Full);
        }
        for path in paths {
            self.0
                .entry(path)
                .and_modify(|c| c.at = now)
                .or_insert_with(|| Claim {
                    owner: who.clone(),
                    at: now,
                    warned: None,
                });
        }
        Ok(())
    }

    fn release(&mut self, who: &SessionId) -> usize {
        let before = self.0.len();
        self.0.retain(|_, c| &c.owner != who);
        before - self.0.len()
    }

    pub(super) fn paths(&self, who: &SessionId, now: Instant) -> Vec<String> {
        self.0
            .iter()
            .filter(|(_, c)| &c.owner == who && now.saturating_duration_since(c.at) < LEASE)
            .take(10)
            .map(|(p, _)| clean(&p.to_string_lossy(), PATH_MAX))
            .collect()
    }
}

// New files may have no existing parent yet. Resolve the nearest real ancestor,
// including symlinks, and then normalize the missing suffix.
fn resolve(cwd: &str, raw: &str) -> Option<PathBuf> {
    let joined = Path::new(cwd).join(raw);
    if raw.is_empty()
        || !joined.is_absolute()
        || joined.to_str()?.len() > PATH_MAX
        || joined.to_str()?.chars().any(char::is_control)
    {
        return None;
    }
    resolve_path(&joined, 16)
}

fn resolve_path(joined: &Path, redirects: u8) -> Option<PathBuf> {
    let mut missing = Vec::new();
    let mut prefix = joined;
    let mut path = loop {
        match prefix.canonicalize() {
            Ok(p) => break p,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                missing.push(prefix.components().next_back()?);
                prefix = prefix.parent()?;
            }
            _ => return None,
        }
    };
    // A ".." can take us out of the missing subtree and back to real links.
    // Only probe children of an existing directory.
    let mut depth = 0usize;
    let mut pending = missing.into_iter().rev();
    while let Some(component) = pending.next() {
        match component {
            Component::Normal(name) => {
                path.push(name);
                if depth > 0 {
                    depth += 1;
                    continue;
                }
                match path.symlink_metadata() {
                    Ok(meta) if meta.is_symlink() => {
                        // canonicalize also reports NotFound for a link whose
                        // target is about to be created. Reserve that target.
                        let target = path.read_link().ok()?;
                        path.pop();
                        path.push(target);
                        path.extend(pending.map(|part| part.as_os_str()));
                        return resolve_path(&path, redirects.checked_sub(1)?);
                    }
                    Ok(_) => path = path.canonicalize().ok()?,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => depth = 1,
                    _ => return None,
                }
            }
            Component::ParentDir => {
                path.pop();
                depth = depth.saturating_sub(1);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(path)
}

pub(super) fn handle(
    state: &DaemonState,
    members: &[Member],
    me: &Member,
    params: &Value,
) -> Value {
    let Some(items) = params
        .get("paths")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty() && items.len() <= BATCH_MAX)
    else {
        return json!({ "denied": format!("Iyagi: split the edit into batches of 1–{BATCH_MAX} files.") });
    };
    let cwd = text_param(params, "cwd").unwrap_or(&me.cwd);
    let Some(paths) = items
        .iter()
        .map(|v| resolve(cwd, v.as_str()?))
        .collect::<Option<BTreeSet<_>>>()
    else {
        return json!({ "denied": "Iyagi: cannot resolve an edit path. Check the working directory and symbolic links, then retry with the target path." });
    };
    // Drop the board lock before notifying the UI.
    let result = state
        .swarm
        .lock()
        .claims
        .acquire(&me.id, paths, Instant::now());
    match result {
        Ok(()) => json!({ "claimed": true }),
        Err(Conflict::Full) => {
            json!({ "denied": "Iyagi: too many file reservations. Release completed work first." })
        }
        Err(Conflict::Busy {
            owner,
            path,
            announce,
        }) => {
            let id = super::short(&owner);
            if announce {
                let name = members
                    .iter()
                    .find(|peer| peer.id == owner)
                    .map(super::label)
                    .unwrap_or_else(|| id.to_owned());
                super::notify(
                    state,
                    &me.id,
                    "swarm_edit_busy",
                    "File reserved by another terminal",
                    format!("{name}\n{path}"),
                );
            }
            json!({ "denied": format!(
                "Iyagi: terminal {id} is editing {path}. This call acquired no new files. \
                 Work on a different file or coordinate with the owner. Re-read the file and diff before retrying."
            ) })
        }
    }
}

pub(super) fn release(board: &Board, who: &SessionId) -> Value {
    json!({ "released": board.lock().claims.release(who) })
}

pub(crate) fn hook_request(
    payload: &Value,
    agent: &str,
    pty: Option<&str>,
) -> Option<(&'static str, Value)> {
    if !matches!(agent, "claude" | "codex") {
        return None;
    }
    let session = pty.filter(|id| SessionId::parse(id).is_ok())?;
    match text_param(payload, "hook_event_name")? {
        "Stop" | "SessionEnd" => Some((methods::RELEASE, json!({ "session": session }))),
        "PreToolUse" => {
            let (write, paths) = tool_paths(payload, BATCH_MAX + 1);
            if !write || paths.is_empty() {
                return None;
            }
            Some((
                methods::CLAIM,
                json!({
                    "session": session, "cwd": text_param(payload, "cwd"), "paths": paths,
                }),
            ))
        }
        _ => None,
    }
}

pub(crate) fn decision(result: &Value) -> Option<String> {
    if result["claimed"] == true {
        return None;
    }
    let reason = text_param(result, "denied").unwrap_or(
        "Iyagi: could not confirm file ownership. Check the terminal daemon and retry the edit.",
    );
    Some(
        json!({ "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }})
        .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(names: &[&str]) -> BTreeSet<PathBuf> {
        names.iter().map(|p| PathBuf::from(*p)).collect()
    }

    #[test]
    fn conflicting_batch_neither_takes_free_files_nor_refreshes_other_owners() {
        let mut claims = Claims::default();
        let a = SessionId::generate();
        let b = SessionId::generate();
        let now = Instant::now();
        claims.acquire(&a, files(&["z"]), now).unwrap();
        let batch = files(&["a", "z"]);
        for first in [true, false] {
            let error = claims.acquire(&b, batch.clone(), now).unwrap_err();
            assert!(
                matches!(error, Conflict::Busy { owner, announce, .. } if owner == a && announce == first)
            );
        }
        assert!(claims.paths(&b, now).is_empty());
        assert_eq!(claims.release(&b), 0);
        claims
            .acquire(&a, files(&["z"]), now + Duration::from_secs(5))
            .unwrap();
        assert!(claims.acquire(&b, batch.clone(), now + LEASE).is_err());
        claims
            .acquire(&b, batch, now + LEASE + Duration::from_secs(5))
            .unwrap();
        assert_eq!(claims.release(&a), 0);
        assert_eq!(claims.release(&b), 2);
    }

    #[test]
    fn only_a_newer_snapshot_can_remove_an_exited_terminal() {
        let mut claims = Claims::default();
        let a = SessionId::generate();
        let now = Instant::now();
        claims.acquire(&a, files(&["a"]), now).unwrap();
        claims.retain_live(now, &|_| false);
        assert_eq!(claims.paths(&a, now).len(), 1);
        claims.retain_live(now + Duration::from_secs(1), &|_| false);
        assert!(claims.paths(&a, now).is_empty());
    }

    #[test]
    fn concurrent_writers_have_exactly_one_winner() {
        let board = Board::default();
        let barrier = std::sync::Barrier::new(2);
        let claim = || {
            let id = SessionId::generate();
            barrier.wait();
            board
                .lock()
                .claims
                .acquire(&id, files(&["common"]), Instant::now())
                .is_ok()
        };
        std::thread::scope(|s| {
            let a = s.spawn(claim);
            let b = s.spawn(claim);
            assert_ne!(a.join().unwrap(), b.join().unwrap());
        });
    }

    #[test]
    fn relative_aliases_of_new_files_share_a_key_but_other_worktrees_do_not() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().to_str().unwrap();
        std::fs::create_dir(root.path().join("src")).unwrap();
        let key = resolve(cwd, "src/new/a.rs").unwrap();
        assert_eq!(resolve(cwd, "./src/../src/new/a.rs").unwrap(), key);
        assert_ne!(resolve(cwd, "other/src/new/a.rs").unwrap(), key);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.path().join("src"), root.path().join("link")).unwrap();
            assert_eq!(resolve(cwd, "link/new/a.rs").unwrap(), key);
            assert_eq!(
                resolve(cwd, "missing/child/../../link/new/a.rs").unwrap(),
                key
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn pending_symlink_target_stays_reserved_across_creation() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().to_str().unwrap();
        let src = root.path().join("src");
        std::fs::create_dir(&src).unwrap();
        symlink("new/a.rs", src.join("alias")).unwrap();
        symlink(src.join("new"), root.path().join("folder")).unwrap();
        let key = resolve(cwd, "src/new/a.rs").unwrap();
        assert_eq!(resolve(cwd, "src/alias").unwrap(), key);
        assert_eq!(resolve(cwd, "folder/a.rs").unwrap(), key);

        let mut claims = Claims::default();
        let a = SessionId::generate();
        let b = SessionId::generate();
        let now = Instant::now();
        claims.acquire(&a, BTreeSet::from([key]), now).unwrap();
        std::fs::create_dir(src.join("new")).unwrap();
        std::fs::write(src.join("new/a.rs"), b"").unwrap();
        let alias = BTreeSet::from([resolve(cwd, "src/alias").unwrap()]);
        assert!(matches!(
            claims.acquire(&b, alias.clone(), now),
            Err(Conflict::Busy { owner, .. }) if owner == a
        ));
        assert_eq!(claims.release(&a), 1);
        claims.acquire(&b, alias, now).unwrap();
        symlink("loop", src.join("loop")).unwrap();
        assert!(resolve(cwd, "src/loop").is_none());
    }

    #[test]
    fn preflight_sends_only_targets_and_never_claims_reads_or_unmanaged_sessions() {
        let session = SessionId::generate();
        let pty = Some(session.as_str());
        let patch = json!({
            "hook_event_name": "PreToolUse", "cwd": "/repo", "tool_name": "apply_patch",
            "tool_input": { "command": "*** Begin Patch\n*** Update File: a\n*** Move to: b\n+private\n*** Delete File: c\n*** End Patch" }
        });
        let (method, params) = hook_request(&patch, "codex", pty).unwrap();
        assert_eq!(method, methods::CLAIM);
        assert_eq!(params["paths"], json!(["a", "b", "c"]));
        assert!(!params.to_string().contains("private"));
        assert!(hook_request(&patch, "codex", None).is_none());
        let wrapped = json!({
            "hook_event_name": "PreToolUse", "tool_name": "exec",
            "tool_input": { "code": r#"tools.apply_patch("*** Begin Patch\n*** Update File: a\n@@\n+text\n*** End Patch")"# }
        });
        let (_, wrapped_params) = hook_request(&wrapped, "codex", pty).unwrap();
        assert_eq!(wrapped_params["paths"], json!(["a"]));
        let read = json!({"hook_event_name": "PreToolUse", "tool_name": "Read", "tool_input": {"file_path": "a"}});
        assert!(hook_request(&read, "claude", pty).is_none());
        assert!(decision(&json!({"claimed":true})).is_none());
        assert!(decision(&Value::Null).unwrap().contains("deny"));
    }
}
