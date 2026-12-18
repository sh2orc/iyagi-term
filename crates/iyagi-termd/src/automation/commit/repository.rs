//! Review small, ordinary text changes from the detected CLI's checkout.
//! Private indexes, literal paths and a compare-and-swap on the branch keep
//! the user's staged changes out of both the preview and the approved tree.
use super::{issue, stale, Files, RpcError, Ticket, TTL};
use crate::automation::{history, progress};
use crate::workspace::git;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(2);
const MAX_FILE: u64 = 512 * 1024;
const MAX_DIFF: usize = crate::automation::LIST_FRAME_BUDGET;

type Result<T> = std::result::Result<T, RpcError>;

// Once update-ref succeeds the commit exists, even if the index cannot be installed.
pub(super) struct Published {
    pub oid: String,
    pub index_error: Option<RpcError>,
}

#[derive(Clone)]
pub(super) struct Baseline {
    pub root: PathBuf,
    pub branch: String,
    pub head: String,
    // false entries (including staged paths) also count as pre-existing.
    dirty: BTreeMap<String, bool>,
}

pub(super) fn safe_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    path.len() <= 320
        && !path.contains(['\\', ':'])
        && !path.contains(super::unsafe_char)
        && lower.split('/').all(|s| {
            !s.is_empty()
                && !s.starts_with('.')
                && !matches!(
                    s,
                    "node_modules" | "target" | "dist" | "build" | "id_rsa" | "id_ed25519"
                )
        })
        && ![
            "credential",
            "secret",
            "password",
            "private_key",
            "private-key",
            ".env",
        ]
        .iter()
        .any(|s| lower.contains(s))
        && ![".key", ".pem", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"]
            .iter()
            .any(|s| lower.ends_with(s))
        && !history::sensitive(path)
}

impl Baseline {
    pub(super) fn capture(cwd: &Path) -> Option<Self> {
        let root = git::toplevel_within(cwd, TIMEOUT)?
            .ok()?
            .canonicalize()
            .ok()?;
        if progress::too_broad(&root) || root.to_str()?.contains(super::unsafe_char) {
            return None;
        }
        let status = git::progress_status_within(&root, TIMEOUT)?.ok()?;
        Self::parse(root, &status)
    }

    fn parse(root: PathBuf, status: &[u8]) -> Option<Self> {
        let mut branch = None;
        let mut head = None;
        let mut dirty = BTreeMap::new();
        let mut records = std::str::from_utf8(status).ok()?.split('\0');
        while let Some(record) = records.next() {
            if let Some(s) = record.strip_prefix("# branch.oid ") {
                git::validate_oid(s).ok()?;
                head = Some(s.to_owned());
            } else if let Some(s) = record.strip_prefix("# branch.head ") {
                if s == "(detached)" || s.is_empty() || s.contains(super::unsafe_char) {
                    return None;
                }
                branch = Some(s.to_owned());
            } else if let Some(path) = record.strip_prefix("? ") {
                dirty.insert(path.to_owned(), true);
            } else if record.starts_with("1 ") {
                let mut fields = record.splitn(9, ' ');
                let xy = fields.nth(1)?;
                let plain = fields.next()? == "N...";
                let regular = matches!(fields.next()?, "100644" | "100755");
                let path = fields.nth(4)?;
                dirty.insert(
                    path.to_owned(),
                    plain && regular && matches!(xy, ".M" | ".D"),
                );
            } else if record.starts_with("2 ") {
                dirty.insert(record.splitn(10, ' ').nth(9)?.to_owned(), false);
                dirty.insert(records.next()?.to_owned(), false);
            } else if !record.is_empty() && !record.starts_with("# ") {
                return None; // unmerged or unknown status
            }
            if dirty.len() > 5000 {
                return None;
            }
        }
        Some(Self {
            root,
            branch: branch?,
            head: head?,
            dirty,
        })
    }

    fn same_branch(&self, other: &Self) -> bool {
        self.root == other.root && self.branch == other.branch
    }

    // Only a fresh preview can move forward past a commit by another terminal.
    // A branch change or history rewrite starts a new baseline.
    pub(super) fn can_follow(&self, other: &Self) -> bool {
        self.same_branch(other)
            && (self.head == other.head
                || git::is_ancestor_within(&self.root, &self.head, &other.head, TIMEOUT))
    }

    fn eligible(&self, current: &Self, path: &str) -> bool {
        !self.dirty.contains_key(path) && current.dirty.get(path) == Some(&true) && safe_path(path)
    }

    pub(super) fn candidates(&self, current: &Self) -> Vec<String> {
        current
            .dirty
            .keys()
            .filter(|p| self.eligible(current, p))
            .cloned()
            .collect()
    }

    fn check(&self, head: &str, paths: &[String]) -> Result<()> {
        let now = Self::capture(&self.root).ok_or_else(stale)?;
        if !self.same_branch(&now)
            || now.head != head
            || !paths.iter().all(|p| self.eligible(&now, p))
        {
            return Err(stale());
        }
        Ok(())
    }

    pub(super) fn preview(&self, paths: &[String]) -> Result<(Files, String)> {
        let current = Self::capture(&self.root).ok_or_else(stale)?;
        let files = self.preview_at(&current, paths)?;
        Ok((files, current.head))
    }

    pub(super) fn preview_at(&self, current: &Self, paths: &[String]) -> Result<Files> {
        if !self.can_follow(current) {
            return Err(stale());
        }
        let paths: Vec<_> = paths
            .iter()
            .filter(|p| self.eligible(current, p))
            .cloned()
            .collect();
        let repo = Repo::open(&self.root)?;
        if self.head != current.head && !paths.is_empty() {
            let mut compare = vec![
                "diff",
                "--quiet",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                &self.head,
                &current.head,
                "--",
            ];
            compare.extend(paths.iter().map(String::as_str));
            repo.run(&compare).map_err(|_| issue("commit_overlap"))?;
        }
        let tmp = tempfile::tempdir().map_err(|_| failed())?;
        let files = repo.scratch(tmp.path())?.stage(&current.head, &paths)?;
        self.check(&current.head, &paths)?;
        Ok(files)
    }

    pub(super) fn commit(
        &self,
        paths: &[String],
        ticket: &Ticket,
        message: &str,
        still_current: impl FnOnce() -> Result<()>,
    ) -> Result<Published> {
        let repo = Repo::open(&self.root)?;
        repo.check_policy()?;
        let index = repo.dir.join("index");
        let mut lock = IndexLock::acquire(&index)?;
        let head = ticket.head.as_str();
        self.check(head, paths).map_err(|_| mixed())?;
        let tmp = tempfile::tempdir().map_err(|_| failed())?;
        let scratch = repo.scratch(tmp.path())?;
        let files = scratch.stage(head, paths)?;
        if files.len() != paths.len()
            || files.iter().any(|(path, diff)| {
                let hash: [u8; 32] = Sha256::digest(diff.as_bytes()).into();
                ticket.hashes.get(path) != Some(&hash)
            })
        {
            return Err(mixed());
        }
        let tree = scratch.oid(&["write-tree"])?;
        // Only import the approved patch. Never reread working files to
        // populate the real object database after checking their hashes.
        let patch = tmp.path().join("approved.patch");
        let bytes: Vec<u8> = files.iter().flat_map(|(_, diff)| diff.bytes()).collect();
        fs::write(&patch, bytes).map_err(|_| failed())?;
        let isolated = repo.private(&tmp.path().join("approved-index"), None);
        isolated.run(&["read-tree", head])?;
        isolated.run(&[
            "apply",
            "--cached",
            "--whitespace=nowarn",
            "--",
            patch.to_str().ok_or_else(failed)?,
        ])?;
        if tree != isolated.oid(&["write-tree"])? {
            return Err(stale());
        }
        // Bring only the reviewed HEAD -> tree changes into a copy of the
        // actual index. A two-tree merge fails on conflicting staged work.
        let prepared = repo.private(&lock.path, None);
        let staged = repo.staged(head)?;
        prepared.run(&["read-tree", "-i", "-m", head, &tree])?;
        if staged != prepared.staged(&tree)? {
            return Err(mixed());
        }
        let oid = isolated.oid(&["commit-tree", &tree, "-p", head, "-m", message])?;
        self.check(head, paths).map_err(|_| mixed())?;
        repo.check_policy()?;
        still_current()?;
        if ticket.created.elapsed() >= TTL {
            return Err(stale());
        }
        // update-ref checks the expected parent atomically. No shell, push,
        // working-tree write, or implicit retry of a rejected approval.
        let reference = format!("refs/heads/{}", self.branch);
        let reason = if ticket.by_ai {
            "iyagi: AI-approved local commit"
        } else {
            "iyagi: reviewed local commit"
        };
        repo.run(&["update-ref", "-m", reason, &reference, &oid, head])?;
        Ok(Published {
            oid,
            index_error: lock.install(&index).err(),
        })
    }
}

fn failed() -> RpcError {
    issue("commit_git")
}

// The file moved on from the state an approval was bound to, so it now also
// carries work from another terminal, commit or session.
fn mixed() -> RpcError {
    issue("commit_mixed")
}

struct Repo<'a> {
    root: &'a Path,
    dir: PathBuf,
    common: PathBuf,
    drivers: Vec<String>,
    index: Option<PathBuf>,
    objects: Option<PathBuf>,
}

impl<'a> Repo<'a> {
    fn open(root: &'a Path) -> Result<Self> {
        let mut repo = Self {
            root,
            dir: PathBuf::new(),
            common: PathBuf::new(),
            drivers: git::filter_drivers_within(root, TIMEOUT).ok_or_else(failed)?,
            index: None,
            objects: None,
        };
        let resolve = |flag| -> Result<PathBuf> {
            let bytes = repo.run(&["rev-parse", flag])?;
            let path = std::str::from_utf8(&bytes)
                .map_err(|_| failed())?
                .trim_end_matches(['\r', '\n']);
            root.join(path).canonicalize().map_err(|_| failed())
        };
        let dir = resolve("--absolute-git-dir")?;
        repo.common = resolve("--git-common-dir")?;
        repo.dir = dir;
        Ok(repo)
    }

    fn private(&self, index: &Path, objects: Option<PathBuf>) -> Self {
        Self {
            root: self.root,
            dir: self.dir.clone(),
            common: self.common.clone(),
            drivers: self.drivers.clone(),
            index: Some(index.to_path_buf()),
            objects,
        }
    }

    // Even a stale approval must not put unreviewed blobs in the user's Git store.
    fn scratch(&self, tmp: &Path) -> Result<Self> {
        let objects = tmp.join("objects");
        fs::create_dir_all(objects.join("info")).map_err(|_| failed())?;
        let original = self.common.join("objects");
        let path = original
            .to_str()
            .filter(|p| !p.contains(['\r', '\n']))
            .ok_or_else(failed)?;
        fs::write(objects.join("info/alternates"), format!("{path}\n")).map_err(|_| failed())?;
        Ok(self.private(&tmp.join("index"), Some(objects)))
    }

    fn command(&self) -> Command {
        let mut cmd = git::git_command();
        cmd.current_dir(self.root)
            .env("LC_ALL", "C")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env_remove("GIT_EXTERNAL_DIFF")
            .args(["--literal-pathspecs", "-c", "core.splitIndex=false"]);
        for driver in &self.drivers {
            for setting in ["clean=", "smudge=", "process=", "required=false"] {
                cmd.arg("-c").arg(format!("filter.{driver}.{setting}"));
            }
        }
        if let Some(index) = &self.index {
            cmd.env("GIT_INDEX_FILE", index);
        }
        if let Some(objects) = &self.objects {
            cmd.env("GIT_OBJECT_DIRECTORY", objects);
        }
        cmd
    }

    fn run(&self, args: &[&str]) -> Result<Vec<u8>> {
        let output = self
            .command()
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map_err(|_| failed())?;
        if !output.status.success() {
            return Err(failed());
        }
        Ok(output.stdout)
    }

    fn oid(&self, args: &[&str]) -> Result<String> {
        let bytes = self.run(args)?;
        let oid = std::str::from_utf8(&bytes).map_err(|_| failed())?.trim();
        git::validate_oid(oid).map_err(|_| failed())?;
        Ok(oid.to_owned())
    }

    fn staged(&self, tree: &str) -> Result<Vec<u8>> {
        self.run(&[
            "diff-index",
            "--cached",
            "--no-renames",
            "--raw",
            "-z",
            tree,
            "--",
        ])
    }

    // The daemon never runs repository-controlled hooks, filters or signing
    // tools. Defer to the user's Git client when it must enforce local policy.
    fn check_policy(&self) -> Result<()> {
        let blocked = || issue("commit_policy");
        for (key, boolean) in [("core.hooksPath", false), ("commit.gpgSign", true)] {
            let mut cmd = git::git_base_command();
            cmd.current_dir(self.root).arg("config");
            if boolean {
                cmd.arg("--bool");
            }
            let out = cmd.args(["--get", key]).output().map_err(|_| blocked())?;
            match out.status.code() {
                Some(1) => (),
                Some(0) if boolean && out.stdout.starts_with(b"false") => (),
                _ => return Err(blocked()),
            }
        }
        let hooks = self.common.join("hooks");
        for path in [
            "pre-commit",
            "prepare-commit-msg",
            "commit-msg",
            "post-commit",
            "reference-transaction",
        ]
        .map(|h| hooks.join(h))
        .into_iter()
        .chain(
            [
                "MERGE_HEAD",
                "REBASE_HEAD",
                "CHERRY_PICK_HEAD",
                "REVERT_HEAD",
                "rebase-apply",
                "rebase-merge",
                "sequencer",
                "BISECT_LOG",
            ]
            .map(|s| self.dir.join(s)),
        ) {
            if path.try_exists().unwrap_or(true) {
                return Err(blocked());
            }
        }
        Ok(())
    }

    fn small_plain_file(&self, path: &str) -> bool {
        let mut at = self.root.to_path_buf();
        for part in path.split('/') {
            at.push(part);
            match fs::symlink_metadata(&at) {
                Ok(m) if m.is_symlink() => return false,
                Ok(m) if at == self.root.join(path) => return m.is_file() && m.len() <= MAX_FILE,
                Ok(m) if m.is_dir() => (),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return true,
                _ => return false,
            }
        }
        false
    }

    fn stage(&self, head: &str, paths: &[String]) -> Result<Files> {
        let mut allowed: Vec<_> = paths
            .iter()
            .map(String::as_str)
            .filter(|p| safe_path(p) && self.small_plain_file(p))
            .collect();
        if allowed.is_empty() {
            return Ok(Vec::new());
        }
        // Batch metadata reads. Never interpret a path as an option or glob.
        let mut attrs = vec!["check-attr", "-z", "filter", "--"];
        attrs.extend_from_slice(&allowed);
        let attrs = self.run(&attrs)?;
        let mut fields = std::str::from_utf8(&attrs)
            .map_err(|_| failed())?
            .split_terminator('\0');
        allowed.retain(|path| {
            fields.next() == Some(*path)
                && fields.next() == Some("filter")
                && matches!(fields.next(), Some("unspecified" | "unset"))
        });
        if allowed.is_empty() {
            return Ok(Vec::new());
        }
        let mut entries = vec!["ls-tree", "-l", "-z", head, "--"];
        entries.extend_from_slice(&allowed);
        let entries = self.run(&entries)?;
        for row in std::str::from_utf8(&entries)
            .map_err(|_| failed())?
            .split_terminator('\0')
        {
            let (meta, name) = row.split_once('\t').ok_or_else(failed)?;
            let size = meta
                .split_whitespace()
                .nth(3)
                .and_then(|s| s.parse::<u64>().ok());
            if size.is_none_or(|n| n > MAX_FILE) {
                allowed.retain(|p| *p != name);
            }
        }
        if allowed.is_empty() {
            return Ok(Vec::new());
        }
        self.run(&["read-tree", head])?;
        let mut add = vec!["add", "--"];
        add.extend_from_slice(&allowed);
        self.run(&add)?;
        // A directory or a case-folding alias must not add extra entries.
        let changed = self.run(&[
            "diff",
            "--cached",
            "--name-only",
            "--no-renames",
            "-z",
            head,
            "--",
        ])?;
        let changed: Vec<_> = changed
            .split(|b| *b == 0)
            .filter(|p| !p.is_empty())
            .collect();
        if changed.len() != allowed.len()
            || !allowed.iter().all(|p| changed.contains(&p.as_bytes()))
        {
            return Err(stale());
        }
        let mut files = Vec::new();
        let mut total = 0;
        for path in allowed {
            let bytes = self.run(&[
                "diff",
                "--cached",
                "--full-index",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--src-prefix=a/",
                "--dst-prefix=b/",
                head,
                "--",
                path,
            ])?;
            if bytes.len() > MAX_DIFF {
                return Err(issue("commit_limit"));
            }
            let Ok(patch) = String::from_utf8(bytes) else {
                continue;
            };
            // Git's binary markers are unprefixed. Text in a hunk starts with +, - or a space.
            if patch.is_empty()
                || patch
                    .lines()
                    .any(|line| line.starts_with("Binary files ") || line == "GIT binary patch")
                || patch.contains("BEGIN PRIVATE KEY")
                || patch.contains("PRIVATE KEY-----")
                || patch
                    .lines()
                    .take(4)
                    .any(|l| l.ends_with(" 120000") || l.ends_with(" 160000"))
                || patch
                    .chars()
                    .any(|c| super::unsafe_char(c) && !matches!(c, '\r' | '\n' | '\t'))
                || history::sensitive(&patch)
            {
                continue;
            }
            total += patch.len();
            if total > MAX_DIFF {
                return Err(issue("commit_limit"));
            }
            files.push((path.to_owned(), patch));
        }
        Ok(files)
    }
}

// Same lock convention as Git: never remove another process's lock. Prepare
// the new index completely before publishing the commit.
struct IndexLock {
    path: PathBuf,
    owned: bool,
}

impl IndexLock {
    fn acquire(index: &Path) -> Result<Self> {
        if !fs::symlink_metadata(index).map_err(|_| failed())?.is_file() {
            return Err(failed());
        }
        let path = index.with_extension("lock");
        let mut file = fs::File::create_new(&path).map_err(|_| issue("commit_busy"))?;
        let lock = Self { path, owned: true };
        let mut source = fs::File::open(index).map_err(|_| failed())?;
        let meta = source.metadata().map_err(|_| failed())?;
        if !meta.is_file() || meta.len() > 64 * 1024 * 1024 {
            return Err(issue("commit_limit"));
        }
        file.set_permissions(meta.permissions())
            .map_err(|_| failed())?;
        std::io::copy(&mut source, &mut file).map_err(|_| failed())?;
        Ok(lock)
    }

    fn install(&mut self, index: &Path) -> Result<()> {
        fs::rename(&self.path, index).map_err(|_| issue("commit_index"))?;
        self.owned = false;
        Ok(())
    }
}

impl Drop for IndexLock {
    fn drop(&mut self) {
        if self.owned {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::commit::{Candidate, Progress, Response, MAX_FILES};
    use crate::workspace::git::run_git_for_test as git;
    use std::sync::Arc;

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        git(root, &["config", "user.name", "test"]);
        git(root, &["config", "user.email", "test@example.org"]);
        git(root, &["config", "commit.gpgSign", "false"]);
        for name in ["dirty.txt", "staged.txt", "source.txt", "obsolete.txt"] {
            fs::write(root.join(name), "original\n").unwrap();
        }
        git(
            root,
            &[
                "add",
                "--",
                "dirty.txt",
                "staged.txt",
                "source.txt",
                "obsolete.txt",
            ],
        );
        git(root, &["commit", "-q", "-m", "base"]);
        dir
    }

    #[test]
    fn selected_text_describing_binary_diffs_stays_in_the_preview() {
        let dir = repo();
        let root = dir.path();
        let base = Baseline::capture(root).unwrap();
        fs::write(root.join("source.txt"), "updated\n").unwrap();
        fs::write(
            root.join("guide.txt"),
            "Binary files a/x and b/x differ\nGIT binary patch\n",
        )
        .unwrap();
        fs::write(root.join("image.bin"), b"\0\x01\x02").unwrap();
        let selected = ["source.txt".into(), "guide.txt".into(), "image.bin".into()];
        let (files, _) = base.preview(&selected).unwrap();
        let shown: Vec<_> = files.iter().map(|(path, _)| path.as_str()).collect();
        assert_eq!(shown, ["source.txt", "guide.txt"]);
    }

    #[test]
    fn reviewed_subset_excludes_preexisting_and_foreign_work_and_preserves_the_index() {
        let dir = repo();
        let root = dir.path();
        fs::write(root.join("dirty.txt"), "user edits\n").unwrap();
        fs::write(root.join("staged.txt"), "staged by user\n").unwrap();
        git(root, &["add", "--", "staged.txt"]);
        let base = Baseline::capture(root).unwrap();
        fs::write(root.join("dirty.txt"), "overlapping edits\n").unwrap();
        fs::write(root.join("source.txt"), "updated\n").unwrap();
        fs::write(root.join("other.txt"), "unrelated\n").unwrap();
        fs::write(root.join("new file.txt"), "new\n").unwrap();
        fs::write(root.join(".env"), "TOKEN=hidden\n").unwrap();
        fs::write(root.join("unsafe.txt"), "PASSWORD=hidden\n").unwrap();
        fs::remove_file(root.join("obsolete.txt")).unwrap();
        let paths = base.candidates(&Baseline::capture(root).unwrap());
        assert_eq!(
            paths,
            [
                "new file.txt",
                "obsolete.txt",
                "other.txt",
                "source.txt",
                "unsafe.txt"
            ]
        );
        let (files, head) = base.preview(&paths).unwrap();
        assert_eq!(files.len(), 4);
        assert!(files.iter().all(|(p, _)| p != "unsafe.txt"));
        assert_eq!(
            git(root, &["diff", "--cached", "--name-only"]),
            "staged.txt"
        );
        let selected = [
            "source.txt".into(),
            "new file.txt".into(),
            "obsolete.txt".into(),
        ];
        let published = base
            .commit(
                &selected,
                &Ticket::new(&files, head),
                "fix: update source",
                || Ok(()),
            )
            .unwrap();
        assert!(published.index_error.is_none());
        let oid = published.oid;
        assert_eq!(git(root, &["rev-parse", "HEAD"]), oid);
        assert_eq!(
            git(root, &["diff", "--name-only", "HEAD^", "HEAD"]),
            "new file.txt\nobsolete.txt\nsource.txt"
        );
        assert_eq!(
            git(root, &["diff", "--cached", "--name-only"]),
            "staged.txt"
        );
        assert_eq!(git(root, &["show", ":staged.txt"]), "staged by user");
        assert_eq!(git(root, &["diff", "--name-only"]), "dirty.txt");
        let (remaining, new_head) = base.preview(&paths).unwrap();
        assert_eq!(new_head, oid);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].0, "other.txt");
    }

    #[test]
    fn paged_selection_stays_within_the_proposal_and_partial_commits_require_new_approval() {
        let dir = repo();
        let base = Arc::new(Baseline::capture(dir.path()).unwrap());
        let paths: Vec<_> = (0..=MAX_FILES).map(|n| format!("src/{n:03}.rs")).collect();
        let candidate =
            Candidate::new(Arc::clone(&base), paths.clone(), "feat: parser".into()).unwrap();
        assert!(candidate.scope(None).is_err());
        assert!(candidate.scope(Some(&[])).is_err());
        assert!(candidate.scope(Some(&["../other".into()])).is_err());
        assert!(candidate.scope(Some(&["other.txt".into()])).is_err());
        assert!(candidate
            .scope(Some(&[paths[0].clone(), paths[0].clone()]))
            .is_err());
        let Response::Files { paths: last, .. } = candidate.page(MAX_FILES).unwrap() else {
            panic!("expected names, not a diff");
        };
        assert_eq!(last.as_slice(), &paths[MAX_FILES..]);
        assert!(candidate.page(paths.len()).is_err());
        let selected = candidate.scope(Some(&last)).unwrap();
        let mut reviewed = Ticket::new(
            &vec![(selected[0].clone(), "+new".into())],
            base.head.clone(),
        );
        reviewed.excluded.push(paths[0].clone());
        let mut result = Published {
            oid: "a".repeat(40),
            index_error: None,
        };
        let progress = Progress::published(&candidate, &result, selected, &reviewed);
        assert_eq!(progress.last_commit.as_ref(), Some(&result.oid));
        let rest = progress.pending.unwrap();
        assert_eq!(rest.paths.as_slice(), &paths[1..MAX_FILES]);
        assert_eq!(rest.base.head, result.oid);
        assert_ne!(rest.proposal.id, candidate.proposal.id);
        assert!(rest.proposal.message.is_empty());
        assert!(rest.ticket.lock().unwrap().is_none());

        result.index_error = Some(issue("commit_index"));
        let warning = Progress::published(&candidate, &result, selected, &reviewed);
        assert_eq!(warning.last_commit, Some(result.oid));
        assert!(warning.index_warning && warning.pending.is_none());
    }

    #[test]
    fn delegated_approval_binds_pre_inference_changes_and_rechecks_permission() {
        let dir = repo();
        let root = dir.path();
        let base = Arc::new(Baseline::capture(root).unwrap());
        let mut progress = Progress {
            base: Some(Arc::clone(&base)),
            ..Progress::default()
        };
        fs::write(root.join("source.txt"), "reviewed\n").unwrap();
        fs::write(root.join("other.txt"), "other session\n").unwrap();
        let current = Baseline::capture(root).unwrap();
        let snapshot = || {
            progress
                .snapshot_at(&current, "Updated source.txt")
                .unwrap()
        };
        let (foreign, cancelled, changed, approved) =
            (snapshot(), snapshot(), snapshot(), snapshot());
        progress.pending = Candidate::new(
            Arc::clone(&base),
            base.candidates(&current),
            "fix: source".into(),
        );
        let paths = ["source.txt".into()];
        let mut unbound = progress.clone();
        assert!(!unbound.finish_delegation(None, false, &[], || true));
        assert!(unbound.proposal().is_none() && unbound.skipped());
        assert!(!progress.delegate(foreign, &["other.txt".into()], || true));
        assert!(progress.mixed_blocked);
        let calls = std::cell::Cell::new(0);
        assert!(!progress.delegate(cancelled, &paths, || {
            calls.set(calls.get() + 1);
            calls.get() == 1
        }));
        assert_eq!(calls.get(), 2);
        assert!(!progress.mixed_blocked);
        fs::write(root.join("source.txt"), "concurrent edit\n").unwrap();
        assert!(!progress.delegate(changed, &paths, || true));
        assert!(progress.mixed_blocked);
        assert!(progress.pending.is_some());
        assert_eq!(git(root, &["rev-parse", "HEAD"]), base.head);
        fs::write(root.join("source.txt"), "reviewed\n").unwrap();
        assert!(progress.finish_delegation(Some(approved), false, &paths, || true));
        assert!(!progress.mixed_blocked);
        assert!(progress.last_by_ai);
        assert_eq!(
            progress.last_commit.as_ref().unwrap(),
            &git(root, &["rev-parse", "HEAD"])
        );
        assert_eq!(
            git(root, &["diff", "--name-only", "HEAD^", "HEAD"]),
            "source.txt"
        );
        assert!(progress.proposal().is_none() && progress.skipped());
        let now = Baseline::capture(root).unwrap();
        assert!(progress.snapshot_at(&now, "Updated other.txt").is_err());
    }

    #[test]
    fn unrelated_commits_require_a_new_ticket_and_overlapping_commits_are_refused() {
        let dir = repo();
        let root = dir.path();
        let base = Baseline::capture(root).unwrap();
        let paths = ["source.txt".into()];
        fs::write(root.join("source.txt"), "first\n").unwrap();
        let (files, head) = base.preview(&paths).unwrap();
        let old = Ticket::new(&files, head);
        fs::write(root.join("dirty.txt"), "other work\n").unwrap();
        git(root, &["commit", "-q", "-m", "other", "--", "dirty.txt"]);
        assert!(base.commit(&paths, &old, "stale", || Ok(())).is_err());
        let (fresh, head) = base.preview(&paths).unwrap();
        assert_eq!(head, git(root, &["rev-parse", "HEAD"]));
        assert_eq!(files, fresh);
        let ticket = Ticket::new(&fresh, head.clone());
        let published = base
            .commit(&paths, &ticket, "fix: source", || Ok(()))
            .unwrap();
        assert!(published.index_error.is_none());
        assert_eq!(git(root, &["rev-parse", "HEAD^"]), head);
        fs::write(root.join("source.txt"), "one more edit\n").unwrap();
        assert!(base.preview(&paths).is_err());
    }

    #[test]
    fn late_worktree_edits_staging_branch_changes_and_hooks_prevent_publication() {
        let dir = repo();
        let root = dir.path();
        let base = Baseline::capture(root).unwrap();
        let paths = ["source.txt".into()];
        fs::write(root.join("source.txt"), "first\n").unwrap();
        let (files, head) = base.preview(&paths).unwrap();
        let reviewed = Ticket::new(&files, head);
        let attempt = || base.commit(&paths, &reviewed, "fix: source", || Ok(()));
        fs::write(root.join("source.txt"), "later\n").unwrap();
        assert!(attempt().is_err());
        fs::write(root.join("source.txt"), "first\n").unwrap();
        git(root, &["add", "--", "source.txt"]);
        assert!(attempt().is_err());
        assert_eq!(git(root, &["show", ":source.txt"]), "first");
        git(root, &["restore", "--staged", "--", "source.txt"]);
        git(root, &["checkout", "-q", "-b", "another"]);
        assert!(attempt().is_err());
        git(root, &["checkout", "-q", &base.branch]);
        git(root, &["config", "commit.gpgSign", "true"]);
        assert!(attempt().is_err());
        git(root, &["config", "commit.gpgSign", "false"]);
        git(root, &["config", "core.hooksPath", "local-hooks"]);
        assert!(attempt().is_err());
        assert!(!root.join(".git/index.lock").exists());
        assert_eq!(git(root, &["rev-parse", "HEAD"]), base.head);
    }

    #[test]
    fn preexisting_and_overlapping_changes_block_delegation_with_a_reason() {
        let dir = repo();
        let root = dir.path();
        fs::write(root.join("dirty.txt"), "user edits\n").unwrap();
        let base = Arc::new(Baseline::capture(root).unwrap());
        let mut progress = Progress {
            base: Some(Arc::clone(&base)),
            ..Progress::default()
        };
        fs::write(root.join("source.txt"), "agent\n").unwrap();
        let current = Baseline::capture(root).unwrap();
        let screen = "Updated source.txt and dirty.txt";
        let snapshot = progress.snapshot_at(&current, screen).unwrap();
        progress.pending = Candidate::new(
            Arc::clone(&base),
            base.candidates(&current),
            "fix: source".into(),
        );
        // Already dirty before the rule's first input: someone else's work.
        assert!(!progress.delegate(snapshot, &["dirty.txt".into()], || true));
        assert!(progress.mixed_blocked);
        assert_eq!(git(root, &["rev-parse", "HEAD"]), base.head);

        // Another commit touched a new path the terminal reports as changed.
        fs::write(root.join("staged.txt"), "other session\n").unwrap();
        git(root, &["commit", "-q", "-m", "other", "--", "staged.txt"]);
        fs::write(root.join("staged.txt"), "agent\n").unwrap();
        let now = Baseline::capture(root).unwrap();
        let Err(error) = progress.snapshot_at(&now, "Updated staged.txt") else {
            panic!("an overlapping commit must refuse the snapshot");
        };
        assert!(crate::automation::commit::is_mixed(&error));
    }
}
