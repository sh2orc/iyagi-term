//! 셸에서 도는 무거운 빌드·시험(cargo·rustc·vitest …) 감지. 에이전트 감시
//! ([`crate::agent_watch`])가 이미 1초마다 훑은 프로세스 트리를 읽기만 한다 —
//! 신호·우선순위·예약·동시 실행 수는 건드리지 않는다. 결과는
//! `WorkloadSummary.heavy_task`에 실려, 앱이 상태를 보이고 스스로 이어서 여는
//! 에이전트의 시작만 늦추는 데 쓴다.

use std::collections::HashMap;
use std::sync::Arc;

use term_contracts::ids::WorkloadId;
use term_contracts::metrics::MetricQuality;
use term_platform::proc_scan::ProcessBrief;

use crate::agent_watch::names_binary;
use crate::state::DaemonState;

/// 이름이 곧 작업인 실행 파일.
const BINARIES: &[&str] = &["cargo", "rustc", "xcodebuild"];

/// node가 실행하는 도구와 그 시작 파일 이름(`.bin` 링크와 패키지 안 파일).
const NODE_TOOLS: &[(&str, &[&str])] = &[
    ("vitest", &["vitest", "vitest.mjs"]),
    ("jest", &["jest", "jest.js"]),
    ("tsc", &["tsc"]),
];

/// 다음 인수를 값으로 쓰는 node 플래그 — 그 값을 시작 파일로 읽지 않는다.
const NODE_VALUE_FLAGS: &[&str] = &[
    "-r",
    "--require",
    "--import",
    "--loader",
    "--experimental-loader",
    "-C",
    "--conditions",
    "--env-file",
    "--env-file-if-exists",
];

/// 이만큼 CPU를 쓰면 일하는 중이다. 파일 변경을 기다리는 `vitest --watch`나 빌드
/// 잠금을 기다리는 cargo는 이름이 같아도 0에 가깝다.
const BUSY_CORES: f64 = 0.5;
/// 연속으로 이만큼 바빠야 알린다 — `cargo --version` 같은 순간 명령은 지나친다.
const BUSY_TICKS: u32 = 2;
/// 프로세스는 있는데 연속으로 이만큼 조용하면 내린다. 시험이 잠깐 기다리는 사이
/// 표시가 깜빡이지 않게 길게 잡는다.
const QUIET_TICKS: u32 = 15;

/// 이 프로세스가 무거운 작업인가. 실행 파일과 node의 시작 파일만 본다 — 다른
/// 인수에 이름이 들어 있는 것(`vim vitest.config.ts`, `grep cargo`)은 작업이 아니다.
fn heavy_tool(process: &ProcessBrief) -> Option<&'static str> {
    let is = |binary: &str| {
        process
            .exe
            .iter()
            .chain(process.cmd.first())
            .any(|path| names_binary(path, binary))
    };
    if let Some(tool) = BINARIES.iter().find(|binary| is(binary)) {
        return Some(tool);
    }
    // vitest는 자기 argv를 "node (vitest)"로 바꿔 쓴다.
    if process.cmd.first().is_some_and(|title| {
        title == "node (vitest)"
            || title
                .strip_prefix("node (vitest ")
                .and_then(|id| id.strip_suffix(')'))
                .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
    }) {
        return Some("vitest");
    }
    if !is("node") {
        return None;
    }
    let mut args = process.cmd.iter().skip(1);
    while let Some(arg) = args.next() {
        if NODE_VALUE_FLAGS.contains(&arg.as_str()) {
            args.next();
        } else if !arg.starts_with('-') {
            let script = arg.rsplit(['/', '\\']).next()?;
            return NODE_TOOLS
                .iter()
                .find(|(_, files)| files.contains(&script))
                .map(|(tool, _)| *tool);
        }
    }
    None
}

/// 한 셸에서 지켜보는 상태(틱 사이에 살아남는다).
#[derive(Default)]
pub(crate) struct HeavyWatch {
    busy: u32,
    quiet: u32,
    active: bool,
}

impl HeavyWatch {
    // 첫 CPU 표본에는 차분값이 없다. 같은 미측정 표본을 연속으로 봐도 새 작업을
    // 알리지 않는다. 이미 확인한 작업은 계측이 잠시 끊겨도 그대로 둔다.
    fn observe_cpu(
        &mut self,
        found: Option<&'static str>,
        cores: Option<f64>,
    ) -> Option<&'static str> {
        self.step(
            found,
            cores.map_or(self.active, |value| value >= BUSY_CORES),
        )
    }

    /// 이번 틱의 관찰을 더하고, 지금 알릴 작업을 돌려준다.
    fn step(&mut self, found: Option<&'static str>, busy: bool) -> Option<&'static str> {
        let Some(tool) = found else {
            *self = Self::default();
            return None;
        };
        if busy {
            self.busy += 1;
            self.quiet = 0;
            self.active |= self.busy >= BUSY_TICKS;
        } else {
            self.busy = 0;
            self.quiet += 1;
            self.active &= self.quiet < QUIET_TICKS;
        }
        self.active.then_some(tool)
    }
}

/// 셸의 유효한 CPU 사용량. 첫 표본과 측정 실패를 실제 부하와 구분한다.
fn cpu_cores(state: &DaemonState, workload_id: &WorkloadId) -> Option<f64> {
    let usage = state.usage_cache.lock().unwrap_or_else(|p| p.into_inner());
    usage
        .get(workload_id)
        .map(|usage| &usage.cpu_cores)
        .filter(|cpu| {
            matches!(
                cpu.quality,
                MetricQuality::Measured | MetricQuality::Estimated
            )
        })
        .and_then(|cpu| cpu.value)
}

/// 셸마다 무거운 작업을 다시 보고, 바뀐 셸만 `workload.changed`로 알린다.
pub(crate) fn observe(
    state: &Arc<DaemonState>,
    shells: &[(WorkloadId, u32)],
    trees: &HashMap<u32, Vec<ProcessBrief>>,
    watched: &mut HashMap<WorkloadId, HeavyWatch>,
) {
    watched.retain(|id, _| shells.iter().any(|(shell, _)| shell == id));
    for (workload_id, root) in shells {
        let found = trees
            .get(root)
            .and_then(|tree| tree.iter().find_map(heavy_tool));
        let cores = found.and_then(|_| cpu_cores(state, workload_id));
        let task = watched
            .entry(workload_id.clone())
            .or_default()
            .observe_cpu(found, cores);
        tracing::debug!(%workload_id, found, cores, active = task.is_some(), "heavy task observation");
        let Some(entry) = state.workload_entry(workload_id) else {
            continue;
        };
        let changed = {
            let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            std::mem::replace(&mut guard.heavy_task, task) != task
        };
        if changed {
            state.workload_state_changed(workload_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(exe: &str, cmd: &[&str]) -> ProcessBrief {
        ProcessBrief {
            pid: 1,
            ppid: 0,
            name: String::new(),
            exe: Some(exe.to_string()),
            cmd: cmd.iter().map(|arg| arg.to_string()).collect(),
        }
    }

    #[test]
    fn builds_and_test_runners_are_recognized_by_what_runs() {
        for (exe, cmd, tool) in [
            (
                "/u/.rustup/toolchains/x/bin/cargo",
                &["cargo", "test"][..],
                "cargo",
            ),
            (
                "/u/.rustup/toolchains/x/bin/rustc",
                &["rustc", "--crate-name", "a"],
                "rustc",
            ),
            (r"C:\rust\bin\CARGO.EXE", &["cargo", "build"], "cargo"),
            (
                "/opt/node",
                &["node", "/p/node_modules/.bin/vitest", "run"],
                "vitest",
            ),
            (
                "/opt/node",
                &[
                    "node",
                    "--max-old-space-size=4096",
                    "/p/node_modules/vitest/vitest.mjs",
                ],
                "vitest",
            ),
            (
                "/opt/node",
                &["node", "-r", "/p/hook.js", "/p/node_modules/.bin/jest"],
                "jest",
            ),
            (
                r"C:\node\node.exe",
                &["node", r"C:\p\node_modules\typescript\bin\tsc", "-b"],
                "tsc",
            ),
            // vitest가 argv를 바꿔 쓴 뒤(주 프로세스·일꾼).
            ("/opt/node", &["node (vitest)", "", ""], "vitest"),
            ("/opt/node", &["node (vitest 3)"], "vitest"),
        ] {
            assert_eq!(heavy_tool(&process(exe, cmd)), Some(tool), "{cmd:?}");
        }
    }

    #[test]
    fn vitest_titles_do_not_hold_automatic_resume_for_lookalikes() {
        for (title, expected) in [
            ("node (vitest)", Some("vitest")),
            ("node (vitest 3)", Some("vitest")),
            ("node (vitest-preview)", None),
            ("node (vitest preview)", None),
        ] {
            let tool = heavy_tool(&process("/opt/node", &[title]));
            let mut watch = HeavyWatch::default();
            assert_eq!(watch.observe_cpu(tool, Some(1.0)), None);
            assert_eq!(watch.observe_cpu(tool, Some(1.0)), expected, "{title}");
        }
    }

    #[test]
    fn node_option_values_do_not_hide_a_busy_build() {
        for (flag, value) in [
            ("--conditions", "development"),
            ("-C", "development"),
            ("--env-file", ".env"),
            ("--env-file-if-exists", ".env.local"),
            ("--experimental-loader", "/p/loader.mjs"),
        ] {
            let cmd = [
                "node",
                flag,
                value,
                "/p/node_modules/typescript/bin/tsc",
                "-b",
            ];
            let tool = heavy_tool(&process("/opt/node", &cmd));
            let mut watch = HeavyWatch::default();
            assert_eq!(watch.observe_cpu(tool, Some(1.0)), None);
            assert_eq!(watch.observe_cpu(tool, Some(1.0)), Some("tsc"), "{cmd:?}");
        }
    }

    #[test]
    fn names_in_arguments_and_look_alikes_are_not_builds() {
        for (exe, cmd) in [
            ("/usr/bin/vim", &["vim", "cargo"][..]),
            ("/usr/bin/vim", &["vim", "node_modules/.bin/vitest"]),
            ("/usr/bin/grep", &["grep", "-r", "rustc", "."]),
            ("/bin/zsh", &["zsh", "-c", "cargo test && vitest run"]),
            ("/u/.cargo/bin/cargo-watch", &["cargo-watch", "-x", "test"]),
            ("/opt/claude", &["claude", "run cargo test"]),
            ("/opt/node", &["node", "/p/server.js", "vitest"]),
            ("/opt/node", &["node", "-C", "jest", "/p/app.js"]),
            ("/opt/node", &["node", "/p/vitest.config.mjs"]),
            ("/opt/node", &["node", "-r", "/p/node_modules/.bin/vitest"]),
            ("/opt/node", &["node"]),
            ("/opt/node", &[]),
        ] {
            assert_eq!(heavy_tool(&process(exe, cmd)), None, "{cmd:?}");
        }
        // 실행 경로도 argv도 읽지 못한 프로세스.
        let unreadable = ProcessBrief {
            exe: None,
            ..process("", &[])
        };
        assert_eq!(heavy_tool(&unreadable), None);
    }

    #[test]
    fn a_task_is_reported_only_while_it_keeps_working() {
        let mut watch = HeavyWatch::default();
        // 순간 명령은 지나친다.
        assert_eq!(watch.step(Some("cargo"), true), None);
        assert_eq!(watch.step(None, false), None);
        assert_eq!(watch.step(Some("cargo"), true), None);
        assert_eq!(watch.step(Some("cargo"), true), Some("cargo"));
        // 잠깐 조용해도 남고, 그 사이 다시 바쁘면 처음부터 센다.
        for _ in 1..QUIET_TICKS {
            assert_eq!(watch.step(Some("cargo"), false), Some("cargo"));
        }
        assert_eq!(watch.step(Some("cargo"), true), Some("cargo"));
        for _ in 1..QUIET_TICKS {
            assert_eq!(watch.step(Some("cargo"), false), Some("cargo"));
        }
        assert_eq!(watch.step(Some("cargo"), false), None);
        // 다시 일하면 다시 알리고, 프로세스가 끝나면 바로 내린다.
        watch.step(Some("cargo"), true);
        assert_eq!(watch.step(Some("cargo"), true), Some("cargo"));
        assert_eq!(watch.step(None, false), None);
        assert_eq!(watch.step(Some("vitest"), true), None);
    }

    #[test]
    fn missing_cpu_samples_do_not_start_or_interrupt_a_build() {
        let mut watch = HeavyWatch::default();
        let tool = Some("cargo");
        for _ in 0..=BUSY_TICKS {
            assert_eq!(watch.observe_cpu(tool, None), None);
        }
        assert_eq!(watch.observe_cpu(tool, Some(1.0)), None);
        assert_eq!(watch.observe_cpu(tool, None), None);
        assert_eq!(watch.observe_cpu(tool, Some(1.0)), None);
        assert_eq!(watch.observe_cpu(tool, Some(1.0)), tool);
        for _ in 0..=QUIET_TICKS {
            assert_eq!(watch.observe_cpu(tool, None), tool);
        }
        assert_eq!(watch.observe_cpu(None, None), None);
    }

    #[test]
    fn a_waiting_watcher_is_never_reported() {
        let mut watch = HeavyWatch::default();
        for tick in 0..200 {
            // 파일을 기다리는 vitest --watch: 이따금 한 틱만 튄다.
            assert_eq!(watch.step(Some("vitest"), tick % 10 == 0), None);
        }
    }
}
