//! # iyagi-termd
//!
//! User-privileged execution daemon shipped with the app (never a system
//! service). Owns PTYs and workload groups independently of any window.
//!
//! Modes:
//! * default — daemon: migrations → crash reconciliation → IPC listener → ready
//! * `--launch-helper` — gated first child of a managed PTY (spec 02 §3)

use clap::{Parser, Subcommand};

/// `claude-exec` subcommand. Bin-crate only: it runs one Claude Code process
/// and exits, so the daemon library never links it.
mod claude_exec;

#[derive(Debug, Subcommand)]
enum Command {
    /// Read one inclusive range (up to 128 records) of retained terminal output.
    HandoffHistory {
        #[arg(long)]
        session: term_contracts::ids::SessionId,
        #[arg(long)]
        from: u64,
        #[arg(long)]
        through: u64,
    },
    /// CLI hook gateway (SOTA_GAP_REVIEW W1-5, spec 02-runner §8): reads a
    /// hook JSON payload from stdin and reports it to the running daemon as
    /// an intervention notice or an agent-session lifecycle event.
    Hook {
        /// Which CLI registered this hook ("claude" | "codex" | "opencode" | "kimi"). Decides the
        /// reported agent id and source label.
        #[arg(long, default_value = "claude")]
        agent: String,
    },
    /// Manage this host's iroh remote access through local daemon RPC.
    Remote {
        #[command(subcommand)]
        command: RemoteCommand,
    },
    /// Install, remove, or inspect local Claude/Codex hooks.
    Integrations {
        #[command(subcommand)]
        command: IntegrationCommand,
    },
    /// Install the headless Linux systemd user unit.
    Service {
        #[command(subcommand)]
        command: ServiceCommand,
    },
    /// Capture Claude Code subscription rate-limit fields for iyagi's
    /// local usage display, then preserve the user's original status line.
    ClaudeUsage,
    /// Provision or inspect orchestration provider connections locally.
    Connection {
        #[command(subcommand)]
        command: iyagi_termd_lib::connections::ConnectionCommand,
    },
    /// Run Claude Code with iyagi's provider routing, then hand this
    /// process over to it (outside a terminal pane).
    ClaudeExec {
        /// Provider routing to apply. `kimi-code` and `kimi-open-platform`
        /// (0.1.8's `cck`) are accepted only to print how to remove it.
        #[arg(long, value_parser = ["zai", "minimax", "anthropic", "kimi-code", "kimi-open-platform"])]
        provider: String,
        /// Main model. Z.ai: any lowercase `glm*` id (e.g. glm-5.4[1m]),
        /// default glm-5.3[1m]. MiniMax: a `MiniMax*` id, default MiniMax-M4[1m].
        #[arg(long, value_name = "ID")]
        main_model: Option<String>,
        /// Claude Code executable. Defaults to the first `claude` on PATH.
        #[arg(long, value_name = "PATH")]
        program: Option<std::path::PathBuf>,
        /// Arguments forwarded to Claude Code (use `--` before flags).
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
}

#[derive(Debug, Subcommand)]
enum RemoteCommand {
    Enable {
        #[arg(long)]
        listen: Option<String>,
    },
    Disable,
    Status,
    Pair {
        #[arg(long)]
        name: Option<String>,
    },
    Devices,
    Revoke {
        id: String,
    },
}

#[derive(Debug, Subcommand)]
enum IntegrationCommand {
    Install {
        #[arg(value_parser = ["claude-hooks", "codex-hooks"])]
        target: String,
    },
    Remove {
        #[arg(value_parser = ["claude-hooks", "codex-hooks"])]
        target: String,
    },
    Status {
        #[arg(value_parser = ["claude-hooks", "codex-hooks"])]
        target: String,
    },
}

#[derive(Debug, Subcommand)]
enum ServiceCommand {
    Install,
}

/// `--version`에 빌드 id(`ipc::build_version`)를 그대로 싣는다. 앱은 연결된
/// 데몬의 hello `daemon_version`을 자기 빌드 id뿐 아니라 디스크의 데몬
/// 바이너리가 보고하는 이 값과도 비교해, 다시 빌드했지만 옛 프로세스가 아직
/// 돌고 있는 데몬을 "오래됨"으로 잡는다(수정이 반영되지 않은 채 계속 도는
/// 개발 함정).
fn cli_version() -> &'static str {
    Box::leak(iyagi_termd_lib::ipc::build_version().into_boxed_str())
}

fn run_remote(data_dir: &std::path::Path, command: RemoteCommand) -> i32 {
    use term_contracts::rpc::methods;

    let (method, params) = match command {
        RemoteCommand::Enable { listen } => (
            methods::REMOTE_ENABLE,
            listen
                .map(|listen| serde_json::json!({ "listen": listen }))
                .unwrap_or_else(|| serde_json::json!({})),
        ),
        RemoteCommand::Disable => (methods::REMOTE_DISABLE, serde_json::json!({})),
        RemoteCommand::Status => (methods::REMOTE_STATUS, serde_json::json!({})),
        RemoteCommand::Pair { name } => (
            methods::REMOTE_PAIR_BEGIN,
            name.map(|name| serde_json::json!({ "device_name": name }))
                .unwrap_or_else(|| serde_json::json!({})),
        ),
        RemoteCommand::Devices => (methods::REMOTE_DEVICES, serde_json::json!({})),
        RemoteCommand::Revoke { id } => (
            methods::REMOTE_REVOKE,
            serde_json::json!({ "device_id": id }),
        ),
    };
    match iyagi_termd_lib::hook::send_rpc(data_dir, method, params) {
        Ok(reply) => {
            if let Some(error) = reply.get("error") {
                eprintln!("daemon rejected: {error}");
                return 1;
            }
            let result = reply
                .get("result")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            match serde_json::to_string_pretty(&result) {
                Ok(text) => {
                    println!("{text}");
                    0
                }
                Err(error) => {
                    eprintln!("response encode: {error}");
                    1
                }
            }
        }
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}

fn print_cli_json<T: serde::Serialize>(result: Result<T, String>) -> i32 {
    match result {
        Ok(value) => match serde_json::to_string_pretty(&value) {
            Ok(text) => {
                println!("{text}");
                0
            }
            Err(error) => {
                eprintln!("response encode: {error}");
                1
            }
        },
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}

fn run_integrations(command: IntegrationCommand) -> i32 {
    use iyagi_termd_lib::integrations::IntegrationOperation;
    let (operation, target) = match command {
        IntegrationCommand::Install { target } => (IntegrationOperation::Install, target),
        IntegrationCommand::Remove { target } => (IntegrationOperation::Remove, target),
        IntegrationCommand::Status { target } => (IntegrationOperation::Status, target),
    };
    print_cli_json(iyagi_termd_lib::integrations::execute(&target, operation))
}

fn run_service(command: ServiceCommand) -> i32 {
    match command {
        ServiceCommand::Install => print_cli_json(iyagi_termd_lib::service::install()),
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "iyagi-termd",
    about = "iyagi execution daemon",
    version = cli_version(),
    disable_help_subcommand = true
)]
struct Cli {
    /// Run as the gated launch helper (spec 02-runner §3).
    #[arg(long, num_args = 2, value_names = ["ENDPOINT", "NONCE"])]
    launch_helper: Option<Vec<String>>,

    #[arg(long, num_args = 2, value_names = ["ENDPOINT", "WORKLOAD"], hide = true)]
    exec_guardian: Option<Vec<String>>,

    #[arg(long, num_args = 2, value_names = ["INPUT", "SHA256"], hide = true)]
    integration_helper: Option<Vec<String>>,

    #[command(subcommand)]
    command: Option<Command>,

    /// Data directory (config/data/runtime tree). Defaults to the platform
    /// local-data dir + Iyagi.
    #[arg(long, global = true)]
    data_dir: Option<std::path::PathBuf>,
}

/// Daily log file name prefix (`iyagi-termd.log.YYYY-MM-DD`) — the same
/// names `rolling::daily` produced, so files from earlier builds are pruned
/// too.
const LOG_FILE_PREFIX: &str = "iyagi-termd.log";
/// Daily log files kept, today's included. 상한이 없어 날마다 하나씩
/// 영원히 쌓이던 로그(61시간 가동에 24개)를 2주로 묶는다 — 넘치면 회전할
/// 때마다 가장 오래된 것부터 지운다.
const LOG_FILES_KEPT: usize = 14;

/// The daemon's daily-rolling file appender under `logs_dir`, keeping at
/// most [`LOG_FILES_KEPT`] files (pruned at startup and on every rotation).
fn daily_log_appender(
    logs_dir: &std::path::Path,
) -> Result<tracing_appender::rolling::RollingFileAppender, tracing_appender::rolling::InitError> {
    tracing_appender::rolling::RollingFileAppender::builder()
        .rotation(tracing_appender::rolling::Rotation::DAILY)
        .filename_prefix(LOG_FILE_PREFIX)
        .max_log_files(LOG_FILES_KEPT)
        .build(logs_dir)
}

/// Initialize tracing. Always writes to stderr (unchanged from before). When
/// `enable_file` is set (the long-running daemon), it ALSO writes a
/// daily-rolling `iyagi-termd.log` under `<data_dir>/logs/` (at most
/// [`LOG_FILES_KEPT`] days), so the daemon keeps a persistent record even
/// though its stderr is nulled once detached.
///
/// The returned `WorkerGuard` flushes the non-blocking file writer on drop and
/// MUST be held for the whole process lifetime — dropping it stops file
/// logging. Falls back to stderr-only (returns `None`) when the log directory
/// or file can't be created, so a bad/unwritable data dir never blocks
/// startup.
fn init_logging(
    data_dir: &std::path::Path,
    enable_file: bool,
) -> Option<tracing_appender::non_blocking::WorkerGuard> {
    use tracing_subscriber::prelude::*;

    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "iyagi_termd_lib=info,iyagi_termd=info".into());
    let stderr_layer = tracing_subscriber::fmt::layer().with_writer(std::io::stderr);

    let mut file_dir_error: Option<(std::path::PathBuf, String)> = None;
    let (file_layer, guard) = if enable_file {
        let logs_dir = data_dir.join("logs");
        let appender = std::fs::create_dir_all(&logs_dir)
            .map_err(|error| error.to_string())
            .and_then(|()| daily_log_appender(&logs_dir).map_err(|error| error.to_string()));
        match appender {
            Ok(appender) => {
                let (non_blocking, guard) = tracing_appender::non_blocking(appender);
                let layer = tracing_subscriber::fmt::layer()
                    .with_ansi(false)
                    .with_writer(non_blocking);
                (Some(layer), Some(guard))
            }
            Err(error) => {
                file_dir_error = Some((logs_dir, error));
                (None, None)
            }
        }
    } else {
        (None, None)
    };

    // `Option<Layer>` is itself a `Layer` (a no-op when `None`), so one
    // registry builds with or without the file sink.
    tracing_subscriber::registry()
        .with(filter)
        .with(stderr_layer)
        .with(file_layer)
        .init();

    if let Some((dir, error)) = file_dir_error {
        tracing::warn!(
            %error,
            dir = %dir.display(),
            "log directory unavailable; logging to stderr only"
        );
    }

    guard
}

fn main() {
    let cli = Cli::parse();

    // Resolve the data dir exactly as the daemon does (below), up front, so
    // the persistent log file can live under it. `default_data_dir` is
    // infallible.
    let data_dir = cli
        .data_dir
        .clone()
        .unwrap_or_else(iyagi_termd_lib::paths::default_data_dir);

    // Only the long-running daemon keeps a persistent log file. The short-lived
    // helper/guardian/CLI invocations stay stderr-only: they run one-shot
    // (often inside a managed PTY), so a rolling file + worker thread would
    // litter the data dir for no benefit.
    let is_daemon = cli.command.is_none()
        && cli.launch_helper.is_none()
        && cli.exec_guardian.is_none()
        && cli.integration_helper.is_none();

    // Held for the whole process: dropping the guard stops the non-blocking
    // file writer. The daemon path keeps it alive until `std::process::exit`.
    let _log_guard = init_logging(&data_dir, is_daemon);

    if let Some(args) = cli.integration_helper {
        std::process::exit(iyagi_termd_lib::mission::integration_exec::helper(
            std::path::Path::new(&args[0]),
            &args[1],
        ));
    }

    if let Some(args) = cli.launch_helper {
        let endpoint = args.first().map(String::as_str).unwrap_or_default();
        let nonce = args.get(1).map(String::as_str).unwrap_or_default();
        std::process::exit(iyagi_termd_lib::helper::run(endpoint, nonce));
    }
    if let Some(args) = cli.exec_guardian {
        #[cfg(target_os = "macos")]
        {
            let workload = term_contracts::ids::WorkloadId::parse(&args[1]);
            let result = workload
                .map_err(|e| std::io::Error::other(e.to_string()))
                .and_then(|id| term_platform::group::macos_guardian::serve(&args[0], &id));
            std::process::exit(match result {
                Ok(()) => 0,
                Err(error) => {
                    tracing::error!(%error, "observer guardian failed");
                    7
                }
            });
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = args;
            std::process::exit(7);
        }
    }

    if let Some(command) = cli.command {
        let code = match command {
            Command::HandoffHistory {
                session,
                from,
                through,
            } => {
                let journal =
                    iyagi_termd_lib::paths::Paths::journal_at(&data_dir, session.as_str());
                match iyagi_termd_lib::handoff::read_page(&journal, from, through) {
                    Ok(text) => {
                        println!("{text}");
                        0
                    }
                    Err(error) => {
                        eprintln!("{}", error.message);
                        1
                    }
                }
            }
            Command::Hook { agent } => iyagi_termd_lib::hook::run(&data_dir, &agent),
            Command::Remote { command } => run_remote(&data_dir, command),
            Command::Integrations { command } => run_integrations(command),
            Command::Service { command } => run_service(command),
            Command::ClaudeUsage => iyagi_termd_lib::claude_usage::run(&data_dir),
            Command::Connection { command } => {
                iyagi_termd_lib::connections::run_cli(&data_dir, command)
            }
            // On unix this replaces the process on success and never returns.
            Command::ClaudeExec {
                provider,
                main_model,
                program,
                args,
            } => claude_exec::run(&data_dir, &provider, main_model.as_deref(), program, &args),
        };
        std::process::exit(code);
    }

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let code = match iyagi_termd_lib::Daemon::start(data_dir, runtime.handle().clone()) {
        Ok(daemon) => runtime.block_on(daemon.run()),
        Err(code) => code,
    };
    // Storage cleanup (writer thread join) happens on drop; force it before
    // exit so the WAL is consistent.
    runtime.shutdown_background();
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 일별 로그는 오늘 파일을 포함해 [`LOG_FILES_KEPT`]개만 남는다 — 이전
    /// 빌드가 같은 이름으로 쌓아 둔 파일도 정리되고, 다른 이름의 파일은
    /// 건드리지 않는다.
    #[test]
    fn daily_log_appender_keeps_at_most_two_weeks_of_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        for day in 1..=24 {
            let name = format!("{LOG_FILE_PREFIX}.2026-09-{day:02}");
            std::fs::write(dir.path().join(name), b"old\n").expect("old log");
        }
        std::fs::write(dir.path().join("unrelated.txt"), b"keep").expect("unrelated");

        let appender = daily_log_appender(dir.path()).expect("appender");
        drop(appender);

        let logs = std::fs::read_dir(dir.path())
            .expect("read logs dir")
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(LOG_FILE_PREFIX)
            })
            .count();
        assert_eq!(logs, LOG_FILES_KEPT);
        assert!(dir.path().join("unrelated.txt").exists());
    }

    #[test]
    fn remote_management_commands_parse() {
        for args in [
            vec!["iyagi-termd", "remote", "status"],
            vec!["iyagi-termd", "remote", "disable"],
            vec!["iyagi-termd", "remote", "devices"],
            vec![
                "iyagi-termd",
                "remote",
                "enable",
                "--listen",
                "127.0.0.1:47391",
            ],
            vec!["iyagi-termd", "remote", "pair", "--name", "phone"],
            vec!["iyagi-termd", "remote", "revoke", "endpoint-id"],
        ] {
            Cli::try_parse_from(args).expect("remote command parses");
        }
        let cli = Cli::try_parse_from([
            "iyagi-termd",
            "remote",
            "enable",
            "--listen",
            "127.0.0.1:47391",
        ])
        .expect("enable command");
        let Some(Command::Remote {
            command: RemoteCommand::Enable { listen },
        }) = cli.command
        else {
            panic!("expected remote enable");
        };
        assert_eq!(listen.as_deref(), Some("127.0.0.1:47391"));
    }

    #[test]
    fn integration_and_service_commands_parse() {
        for args in [
            vec!["iyagi-termd", "integrations", "status", "claude-hooks"],
            vec!["iyagi-termd", "integrations", "install", "codex-hooks"],
            vec!["iyagi-termd", "integrations", "remove", "claude-hooks"],
            vec!["iyagi-termd", "service", "install"],
        ] {
            Cli::try_parse_from(args).expect("R1-6 command parses");
        }
        assert!(
            Cli::try_parse_from(["iyagi-termd", "integrations", "status", "unknown-hooks"])
                .is_err()
        );
    }
}
