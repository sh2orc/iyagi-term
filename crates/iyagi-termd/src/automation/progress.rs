//! "진행 없음" 검사: 보내기 직전 AI CLI의 작업 트리 지문을 지난번 보냄 때와 견준다.
//!
//! 지문은 HEAD·`git status`(추적 파일의 상태와 새 파일 목록)와 바뀐 파일마다의
//! 크기·수정 시각(메타데이터)으로만 만든다 — 파일 내용은 읽지 않는다. Git 저장소가
//! 아니거나, 홈·루트처럼 너무 넓은 곳이거나, 시간 안에 답하지 않으면 "모름"이고
//! 모름은 세지 않는다(멈추게 하지도, 연속을 끊지도 않는다).

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

use crate::workspace::git;

/// git 두 번(최상위 경로·상태)을 합친 상한. 넘으면 이번 검사는 "모름".
const GIT_TIMEOUT: Duration = Duration::from_secs(2);
/// 크기·수정 시각을 볼 바뀐 파일 수 상한(넘으면 불완전한 지문 대신 모름).
const STAT_MAX: usize = 5_000;

/// 보내기 직전에 쓰기 스레드가 하는 검사(엔진 잠금 밖).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Probe {
    /// AI CLI 프로세스 — 작업 디렉터리를 여기서 읽는다.
    pub pid: u32,
    /// 연속 몇 번 그대로면 멈추나.
    pub limit: u32,
    /// 지난번 보냄 직전의 지문.
    pub last: Option<u64>,
    /// 지금까지 연속으로 그대로였던 횟수.
    pub stalls: u32,
}

/// 검사 결과.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Checked {
    /// 이번 지문(모르면 없음 — 그때는 지난 지문을 그대로 둔다).
    pub fingerprint: Option<u64>,
    pub stalls: u32,
    /// 한도를 채웠다 — 보내지 않고 끝낸다.
    pub stalled_out: bool,
    /// 정한 뒤 AI CLI가 끝났다 — 그 CLI에 보내려던 것이니 이번에는 쓰지 않는다.
    pub agent_gone: bool,
}

impl Probe {
    pub(crate) fn check(self) -> Checked {
        let Some(cwd) = term_platform::proc_scan::process_cwd(self.pid) else {
            let gone = !term_platform::proc_scan::process_exists(self.pid);
            return Checked {
                agent_gone: gone,
                ..self.judge(None)
            };
        };
        self.judge(worktree_fingerprint(Path::new(&cwd)))
    }

    fn judge(self, fingerprint: Option<u64>) -> Checked {
        let stalls = match (fingerprint, self.last) {
            (Some(now), Some(last)) if now == last => self.stalls.saturating_add(1),
            (Some(_), _) => 0,
            (None, _) => self.stalls,
        };
        Checked {
            fingerprint,
            stalls,
            stalled_out: fingerprint.is_some() && stalls >= self.limit,
            agent_gone: false,
        }
    }
}

/// 작업 트리 지문. 모르면 없음.
pub(crate) fn worktree_fingerprint(cwd: &Path) -> Option<u64> {
    let deadline = Instant::now() + GIT_TIMEOUT;
    let top = git::toplevel_within(cwd, GIT_TIMEOUT)?.ok()?;
    if too_broad(&top) {
        return None;
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return None;
    }
    let status = git::progress_status_within(&top, remaining)?.ok()?;
    fingerprint(&top, &status, deadline)
}

/// 홈 디렉터리나 루트를 통째로 담은 저장소(dotfiles)는 훑지 않는다 — 수많은
/// 파일을 매번 보게 된다.
pub(super) fn too_broad(top: &Path) -> bool {
    if top.parent().is_none() {
        return true;
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    home.is_some_and(|home| same_dir(top, Path::new(&home)))
}

fn same_dir(a: &Path, b: &Path) -> bool {
    let canonical =
        |path: &Path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canonical(a) == canonical(b)
}

/// 같은 시간 상한 안에서만 본다 — 느린(네트워크) 파일 시스템에서 바뀐 파일이 많으면
/// 이번 검사는 모름이다(일부만 본 지문은 다음 지문과 견줄 수 없다).
fn fingerprint(top: &Path, status: &[u8], deadline: Instant) -> Option<u64> {
    let paths = changed_paths(status);
    // 일부 파일만 보면 나머지 파일의 수정은 감지하지 못해 작업 중인 AI를 중단시킬 수 있다.
    if paths.len() > STAT_MAX {
        return None;
    }
    let mut hasher = DefaultHasher::new();
    status.hash(&mut hasher);
    for path in paths {
        if Instant::now() >= deadline {
            return None;
        }
        match std::fs::symlink_metadata(top.join(path)) {
            Ok(meta) => {
                meta.len().hash(&mut hasher);
                meta.modified()
                    .ok()
                    .and_then(|at| at.duration_since(UNIX_EPOCH).ok())
                    .map(|since| since.as_nanos())
                    .hash(&mut hasher);
            }
            // 지워진 파일 — 목록(상태)이 이미 말해 준다.
            Err(_) => u8::MAX.hash(&mut hasher),
        }
    }
    // 마지막 파일 조회 중에도 기한을 넘길 수 있다.
    (Instant::now() < deadline).then(|| hasher.finish())
}

/// `status --porcelain=v2 -z`에서 바뀐 파일 경로(저장소 최상위 기준).
fn changed_paths(status: &[u8]) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut records = status.split(|&b| b == 0);
    while let Some(record) = records.next() {
        // 칸 수: 1 XY sub mH mI mW hH hI path / 2 … Xscore path(다음 레코드가 원래 경로)
        // / u XY sub m1 m2 m3 mW h1 h2 h3 path / ? path. 머리글(#)·무시(!)는 건너뛴다.
        let fields = match record.first() {
            Some(b'1') => 9,
            Some(b'2') => 10,
            Some(b'u') => 11,
            Some(b'?') => 2,
            _ => continue,
        };
        if let Some(path) = record.splitn(fields, |&b| b == b' ').nth(fields - 1) {
            paths.push(git::path_from_git(path));
        }
        if record.first() == Some(&b'2') {
            records.next();
        }
    }
    paths
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe(last: Option<u64>, stalls: u32) -> Probe {
        Probe {
            pid: 1,
            limit: 2,
            last,
            stalls,
        }
    }

    #[test]
    fn the_same_tree_counts_up_a_change_resets_and_unknown_counts_nothing() {
        // 첫 관찰은 기준이 될 뿐이다.
        let first = probe(None, 0).judge(Some(7));
        assert_eq!((first.stalls, first.stalled_out), (0, false));
        let same = probe(Some(7), 0).judge(Some(7));
        assert_eq!((same.stalls, same.stalled_out), (1, false));
        let again = probe(Some(7), 1).judge(Some(7));
        assert_eq!(
            (again.stalls, again.stalled_out),
            (2, true),
            "한도를 채우면 멈춘다"
        );
        let changed = probe(Some(7), 1).judge(Some(8));
        assert_eq!((changed.stalls, changed.stalled_out), (0, false));
        // 모르면(저장소 아님·시간 초과) 연속을 늘리지도 끊지도 않는다.
        let unknown = probe(Some(7), 1).judge(None);
        assert_eq!(
            (unknown.stalls, unknown.stalled_out, unknown.fingerprint),
            (1, false, None)
        );
    }

    #[test]
    fn porcelain_v2_records_yield_every_changed_path() {
        let status = b"# branch.oid 1234\0# branch.head main\0\
1 .M N... 100644 100644 100644 aaaa bbbb src/main.rs\0\
2 R. N... 100644 100644 100644 aaaa bbbb R100 docs/new name.md\0docs/old name.md\0\
u UU N... 100644 100644 100644 100644 aaaa bbbb cccc conflict.txt\0\
? notes/todo list.txt\0";
        assert_eq!(
            changed_paths(status),
            [
                "src/main.rs",
                "docs/new name.md",
                "conflict.txt",
                "notes/todo list.txt"
            ]
            .map(PathBuf::from)
            .to_vec()
        );
    }

    #[test]
    fn expired_small_scan_cannot_stop_automation() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("work.txt"), "work").unwrap();
        for status in [b"".as_slice(), b"? work.txt\0"] {
            let last = fingerprint(dir.path(), status, Instant::now() + GIT_TIMEOUT).unwrap();
            let expired = fingerprint(dir.path(), status, Instant::now());
            let result = probe(Some(last), 1).judge(expired);
            assert!(!result.stalled_out);
            assert_eq!(result.stalls, 1);
            assert_eq!(result.fingerprint, None);
        }
    }

    #[test]
    fn too_many_changed_files_cannot_be_mistaken_for_no_progress() {
        let dir = tempfile::tempdir().unwrap();
        let status = (0..=STAT_MAX)
            .map(|i| format!("? file-{i}\0"))
            .collect::<String>();
        let observed = fingerprint(
            dir.path(),
            status.as_bytes(),
            Instant::now() + Duration::from_secs(10),
        );
        assert_eq!(observed, None, "an incomplete scan must remain unknown");
        let result = probe(Some(7), 1).judge(observed);
        assert_eq!(result.stalls, 1);
        assert!(
            !result.stalled_out,
            "unknown progress must not stop automation"
        );
    }

    fn git(dir: &Path, args: &[&str]) {
        let status = std::process::Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git runs");
        assert!(
            status.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&status.stderr)
        );
    }

    #[test]
    fn the_fingerprint_follows_edits_new_files_and_commits_but_not_reads() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        git(repo, &["init", "-q"]);
        std::fs::write(repo.join("main.rs"), "fn main() {}\n").unwrap();
        git(repo, &["add", "."]);
        git(repo, &["commit", "-q", "-m", "init"]);
        let base = worktree_fingerprint(repo).expect("a repository has a fingerprint");
        assert_eq!(
            worktree_fingerprint(repo),
            Some(base),
            "아무것도 안 했으면 그대로다"
        );
        let _ = std::fs::read_to_string(repo.join("main.rs")).unwrap();
        assert_eq!(
            worktree_fingerprint(repo),
            Some(base),
            "읽기만 한 것은 진행이 아니다"
        );

        // 추적 파일 고치기 → 바뀐다. 이미 고친 파일을 또 고쳐도(상태 줄은 같다) 바뀐다.
        std::fs::write(repo.join("main.rs"), "fn main() { one(); }\n").unwrap();
        let edited = worktree_fingerprint(repo).unwrap();
        assert_ne!(edited, base);
        std::fs::write(repo.join("main.rs"), "fn main() { one(); two(); }\n").unwrap();
        let edited_again = worktree_fingerprint(repo).unwrap();
        assert_ne!(edited_again, edited, "같은 파일을 다시 고친 것도 진행이다");

        // 새 디렉터리 깊숙이 만든 파일도 보인다.
        std::fs::create_dir_all(repo.join("src/parser")).unwrap();
        std::fs::write(repo.join("src/parser/mod.rs"), "pub fn parse() {}\n").unwrap();
        let added = worktree_fingerprint(repo).unwrap();
        assert_ne!(added, edited_again);

        // 커밋해서 작업 트리가 깨끗해져도 HEAD가 바뀌었다.
        git(repo, &["add", "."]);
        git(repo, &["commit", "-q", "-m", "work"]);
        let committed = worktree_fingerprint(repo).unwrap();
        assert_ne!(committed, base);
        assert_ne!(committed, added);
    }

    /// 저장소 설정의 clean 필터는 데몬에서 돌지 않는다(stat만 바뀐 추적 파일이 있어도).
    #[cfg(unix)]
    #[test]
    fn the_probe_never_runs_a_repository_filter() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        git(repo, &["init", "-q"]);
        std::fs::write(repo.join("main.rs"), "fn main() {}\n").unwrap();
        git(repo, &["add", "."]);
        git(repo, &["commit", "-q", "-m", "init"]);
        let marker = dir.path().join("filter-ran");
        git(
            repo,
            &[
                "config",
                "filter.x.clean",
                &format!("sh -c 'touch {}; cat'", marker.display()),
            ],
        );
        git(repo, &["config", "filter.x.required", "true"]);
        std::fs::write(repo.join(".gitattributes"), "* filter=x\n").unwrap();
        // 내용은 그대로, stat만 바뀌었다 — git은 내용을 견주려고 필터를 돌리려 한다.
        std::thread::sleep(Duration::from_millis(1_100));
        std::fs::write(repo.join("main.rs"), "fn main() {}\n").unwrap();
        assert!(worktree_fingerprint(repo).is_some());
        assert!(!marker.exists(), "저장소의 필터 명령이 돌았다");
    }

    #[test]
    fn a_vanished_agent_defers_the_send() {
        let mut child = std::process::Command::new(if cfg!(windows) { "cmd" } else { "true" })
            .args(if cfg!(windows) {
                &["/C", "exit"][..]
            } else {
                &[][..]
            })
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        let checked = Probe {
            pid,
            limit: 3,
            last: Some(7),
            stalls: 1,
        }
        .check();
        assert!(checked.agent_gone);
        assert!(!checked.stalled_out);
        assert_eq!(checked.stalls, 1, "모름은 세지 않는다");
    }

    #[test]
    fn outside_a_repository_there_is_no_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(worktree_fingerprint(dir.path()), None);
        assert!(too_broad(Path::new("/")));
    }
}
